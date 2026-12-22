import crypto from 'crypto';
import events from 'events';
import net from 'net';

import { WORK_WINDOW } from './ethashJobManager.ts';
import { randomExtraNonce } from './extraNonces.ts';
import type { TakeExtraNonce } from './extraNonces.ts';
import { listenDualStack, normalizeIp } from './netUtil.ts';
import VarDiff from './varDiff.ts';

/*
 * Ethash stratum server.
 *
 * Ethash miners do not speak the Bitcoin stratum in src/stratum.ts — there is
 * no coinbase and no merkle branch to send. They have two dialects of their
 * own, on every port; a connection speaks eth-proxy unless its first message
 * asks for the other one.
 *
 * EthereumStratum/1.0.0 (NiceHash's, "stratum2" in some miners):
 *
 *   -> {"id":1,"method":"mining.subscribe","params":["<miner>","EthereumStratum/1.0.0"]}
 *   <- {"id":1,"result":[["mining.notify","<session>","EthereumStratum/1.0.0"],"<extranonce>"],"error":null}
 *   -> {"id":2,"method":"mining.authorize","params":["<wallet>.<worker>","x"]}
 *   <- {"id":2,"result":true,"error":null}
 *   <- {"id":null,"method":"mining.set_difficulty","params":[difficulty]}
 *   <- {"id":null,"method":"mining.notify","params":["<job>","<seedHash>","<headerHash>",true]}
 *   -> {"id":3,"method":"mining.submit","params":["<wallet>.<worker>","<job>","<nonce>"]}
 *   <- {"id":3,"result":true,"error":null}
 *
 * As in the Bitcoin stratum each connection has its own extranonce: its nonces
 * begin with that, and the miner sends the rest. So a solution belongs to one
 * connection, and the difficulty can be the connection's own, the one of its
 * port or of varDiff.
 *
 * eth-proxy, the default of most miners (ethminer, T-Rex, lolMiner, …):
 *
 *   -> {"id":1,"method":"eth_submitLogin","params":["<wallet>","<worker>"]}
 *   <- {"id":1,"result":true}
 *   -> {"id":2,"method":"eth_getWork","params":[]}
 *   <- {"id":2,"result":[headerHash, seedHash, shareBoundary]}
 *   <- {"id":0,"result":[...]}                 pushed on every new block
 *   -> {"id":3,"method":"eth_submitWork","params":[nonce, headerHash, mixHash]}
 *   <- {"id":3,"result":true|false}
 *   -> {"id":4,"method":"eth_submitHashrate","params":[rate, id]}
 *
 * Here the miner chooses the whole nonce, and a solution is good on every
 * connection of the pool. With different difficulties it would be worth more on
 * one of them than on another. So all of them have the same: the lowest `diff`
 * of the pool's ports.
 *
 * A miner hashes against the SHARE target of its difficulty, which is capped
 * at the network's (src/ethashJobManager.ts); the pool decides separately
 * whether a share also solved the block.
 */

const CLIENT_TIMEOUT_MS = 600000;

const ETHEREUM_STRATUM = 'EthereumStratum/1.0.0';
/** The hashes that a share takes at its difficulty 1 (target 0xffff · 2^208). */
const HASHES_AT_1 = 2 ** 48 / 0xffff;

export interface EthashStratumOptions {
    ports: Record<string, { diff: number; varDiff?: any }>;
    connectionTimeout?: number;
    banning?: {
        enabled?: boolean;
        time?: number;
        invalidPercent?: number;
        checkThreshold?: number;
        purgeInterval?: number;
    };
    /** Gives a connection its extranonce; by default any one. */
    takeExtraNonce?: TakeExtraNonce;
}

let clientCounter = 0;

const bare = (hex: string) => hex.replace(/^0x/, '');

/**
 * One connected miner. Frames newline-delimited JSON and answers the methods
 * of its dialect; everything policy-related is delegated upward.
 */
class StratumClient extends events.EventEmitter {
    [key: string]: any;

    constructor(params: any) {
        super();
        const _this = this;
        const socket = params.socket;
        let buffer = '';
        let isWaiting = false; // with the next line, for an extranonce

        this.id = `${++clientCounter}`;
        this.socket = socket; // varDiff reads socket.localPort
        this.remoteAddress = normalizeIp(socket.remoteAddress);
        this.port = params.port;
        this.difficulty = params.difficulty;
        this.nextDifficulty = null as number | null; // from varDiff
        this.dialect = 'eth-proxy';
        this.extraNonce = null as string | null; // EthereumStratum
        this.authorized = false;
        this.workerName = null as string | null;
        this.lastActivity = Date.now();
        // Rolling accept/reject counts for the ban check.
        this.shares = { valid: 0, invalid: 0 };

        function send(payload: any) {
            if (socket.writable) socket.write(`${JSON.stringify(payload)}\n`);
        }
        this.send = send;

        /** Push work to the miner. */
        this.sendWork = function (work: any) {
            if (!work) return;
            if (_this.dialect === ETHEREUM_STRATUM) sendJob(work);
            // id 0 marks an unsolicited job in eth-proxy
            else send({ id: 0, jsonrpc: '2.0', result: ethProxyWork(work) });
        };

        const ethProxyWork = (work: any) => [
            work.headerHash,
            work.seedHash,
            params.shareTargetFor(_this.difficulty, work).boundary
        ];

        /*
         * EthereumStratum. A work keeps the difficulty that the miner first got
         * it at, and a new one starts with the next work (as the protocol has
         * it): could it change in between, a miner would hold solutions back
         * until they are worth more. The works are kept in the same order as
         * those of the job manager, and leave together with them.
         */
        const jobs = new Map<any, { id: string; difficulty: number }>();
        this.jobs = jobs; // exposed for tests
        let jobCount = 0;
        let sentDifficulty = 0;
        function sendJob(work: any) {
            let job = jobs.get(work);
            if (!job) {
                _this.difficulty = _this.nextDifficulty ?? _this.difficulty;
                job = {
                    id: (++jobCount).toString(16).padStart(8, '0'),
                    difficulty: _this.difficulty
                };
            }
            jobs.delete(work); // to its end
            jobs.set(work, job);
            if (jobs.size > WORK_WINDOW) jobs.delete(jobs.keys().next().value);
            const { difficulty } = params.shareTargetFor(job.difficulty, work);
            if (difficulty !== sentDifficulty) {
                sentDifficulty = difficulty;
                send({
                    id: null,
                    method: 'mining.set_difficulty',
                    params: [difficulty / HASHES_AT_1]
                });
            }
            send({
                id: null,
                method: 'mining.notify',
                params: [
                    job.id,
                    bare(work.seedHash),
                    bare(work.headerHash),
                    true
                ]
            });
        }

        function handleEthereumStratum(message: any) {
            const args = Array.isArray(message.params) ? message.params : [];
            const answer = (result: any, error: any = null) =>
                send({ id: message.id, result, error });
            switch (message.method) {
                case 'mining.subscribe': {
                    const session = crypto.randomBytes(16).toString('hex');
                    const subscribed = () =>
                        answer([
                            ['mining.notify', session, ETHEREUM_STRATUM],
                            _this.extraNonce
                        ]);
                    if (_this.extraNonce) return subscribed();
                    isWaiting = true;
                    _this.emit(
                        'subscribe',
                        String(args[0]),
                        function (extraNonce: string) {
                            _this.extraNonce = extraNonce;
                            isWaiting = false;
                            subscribed();
                            readLines();
                        }
                    );
                    return;
                }
                case 'mining.extranonce.subscribe':
                    // The pool never changes it.
                    return answer(true);
                case 'mining.authorize':
                    return logIn(message, (authorized) =>
                        answer(
                            authorized,
                            authorized
                                ? null
                                : [24, 'unauthorized worker', null]
                        )
                    );
                case 'mining.submit': {
                    if (!_this.authorized)
                        return answer(false, [24, 'unauthorized worker', null]);
                    const [, jobId, rest] = args;
                    const digits = 16 - _this.extraNonce.length;
                    if (
                        typeof jobId !== 'string' ||
                        typeof rest !== 'string' ||
                        !/^[0-9a-f]+$/i.test(bare(rest)) ||
                        bare(rest).length > digits
                    )
                        return answer(false, [20, 'invalid params', null]);
                    const [work, job] =
                        [...jobs].find(([, { id }]) => id === jobId) || [];
                    _this.emit(
                        'submit',
                        {
                            nonce:
                                '0x' +
                                _this.extraNonce +
                                bare(rest).toLowerCase().padStart(digits, '0'),
                            headerHash: work ? work.headerHash : '',
                            difficulty: (job || _this).difficulty
                        },
                        function (accepted: boolean, error?: any) {
                            answer(accepted, error ? [...error, null] : null);
                        }
                    );
                    return;
                }
                default:
                    unsupported(message);
            }
        }

        /*
         * In both dialects the wallet is the login. The name of the rig comes
         * with it ("<wallet>.<rig>"), in a top-level "worker" member of the
         * message (T-Rex), or in both (lolMiner with eth-proxy); params[1] is
         * the PASSWORD (usually "x"). All found against the real miners, not in
         * tests. The pool credits "wallet.rig".
         */
        function logIn(message: any, answer: (authorized: boolean) => void) {
            const text = (value: any) =>
                typeof value === 'string' ? value : '';
            const login = text(
                Array.isArray(message.params) && message.params[0]
            );
            const worker = text(message.worker);
            _this.emit(
                'login',
                { login, worker },
                function (authorized: boolean) {
                    _this.authorized = authorized;
                    _this.workerName =
                        worker && !login.endsWith(`.${worker}`)
                            ? `${login}.${worker}`
                            : login;
                    answer(authorized);
                    if (!authorized) socket.destroy();
                }
            );
        }

        function unsupported(message: any) {
            // Surface the method name: miners that negotiate a different
            // dialect (EthereumStratum/2.0.0, say) show up here rather than
            // silently failing to connect.
            _this.emit(
                'unsupportedMethod',
                message.method,
                JSON.stringify(message.params || []).slice(0, 200)
            );
            send({
                id: message.id,
                jsonrpc: '2.0',
                error: { code: -3, message: 'method not supported' }
            });
        }

        function handleMessage(message: any) {
            if (
                message.method === 'mining.subscribe' &&
                _this.workerName === null &&
                Array.isArray(message.params) &&
                message.params.includes(ETHEREUM_STRATUM)
            )
                _this.dialect = ETHEREUM_STRATUM;
            if (message.method === 'eth_submitHashrate') {
                // Informational only, in both dialects; miners expect an
                // acknowledgement.
                _this.emit(
                    'hashrate',
                    (message.params && message.params[0]) || '0x0'
                );
                send({ id: message.id, jsonrpc: '2.0', result: true });
            } else if (_this.dialect === ETHEREUM_STRATUM)
                handleEthereumStratum(message);
            else handleEthProxy(message);
        }

        function handleEthProxy(message: any) {
            switch (message.method) {
                case 'eth_submitLogin':
                    logIn(message, (authorized) =>
                        send({
                            id: message.id,
                            jsonrpc: '2.0',
                            result: authorized
                        })
                    );
                    break;
                case 'eth_getWork':
                    if (!_this.authorized) {
                        send({
                            id: message.id,
                            jsonrpc: '2.0',
                            error: { code: -1, message: 'unauthorized' }
                        });
                        return;
                    }
                    _this.emit('getWork', function (work: any) {
                        if (!work) {
                            send({
                                id: message.id,
                                jsonrpc: '2.0',
                                error: {
                                    code: -1,
                                    message: 'no work available'
                                }
                            });
                            return;
                        }
                        send({
                            id: message.id,
                            jsonrpc: '2.0',
                            result: ethProxyWork(work)
                        });
                    });
                    break;
                case 'eth_submitWork': {
                    if (!_this.authorized) {
                        send({
                            id: message.id,
                            jsonrpc: '2.0',
                            result: false,
                            error: { code: -1, message: 'unauthorized' }
                        });
                        return;
                    }
                    const [nonce, headerHash, mixHash] = Array.isArray(
                        message.params
                    )
                        ? message.params
                        : [];
                    if (
                        typeof nonce !== 'string' ||
                        typeof headerHash !== 'string' ||
                        typeof mixHash !== 'string'
                    ) {
                        send({
                            id: message.id,
                            jsonrpc: '2.0',
                            result: false,
                            error: { code: -1, message: 'invalid params' }
                        });
                        return;
                    }
                    _this.emit(
                        'submit',
                        { nonce, headerHash, mixHash },
                        function (accepted: boolean, error?: any) {
                            send({
                                id: message.id,
                                jsonrpc: '2.0',
                                result: accepted,
                                error: accepted
                                    ? null
                                    : {
                                          code: error?.[0] ?? -1,
                                          message: error?.[1]
                                      }
                            });
                        }
                    );
                    break;
                }
                default:
                    unsupported(message);
            }
        }

        socket.setEncoding('utf8');
        socket.setKeepAlive(true);

        socket.on('data', function (chunk: string) {
            _this.lastActivity = Date.now();
            buffer += chunk;
            if (buffer.length > 10240) {
                // A miner never sends this much; drop rather than buffer forever.
                buffer = '';
                socket.destroy();
                return;
            }
            readLines();
        });

        // Miners send a handful of messages per second at most; anything wilder
        // is a scanner or a broken client, and it costs us verification work.
        let windowStart = Date.now();
        let windowCount = 0;
        const RATE_WINDOW_MS = 10000;
        const RATE_MAX = 600;

        function readLines() {
            let index: number;
            while (
                !isWaiting &&
                !socket.destroyed &&
                (index = buffer.indexOf('\n')) !== -1
            ) {
                const line = buffer.slice(0, index);
                buffer = buffer.slice(index + 1);
                const now = Date.now();
                if (now - windowStart > RATE_WINDOW_MS) {
                    windowStart = now;
                    windowCount = 0;
                }
                if (++windowCount > RATE_MAX) {
                    _this.emit('floodDetected');
                    socket.destroy();
                    return;
                }
                if (!line.trim()) continue;
                let message: any;
                try {
                    message = JSON.parse(line);
                } catch {
                    _this.emit('malformedMessage', line);
                    socket.destroy();
                    return;
                }
                // A request is a JSON object ("null" parses, then breaks the
                // handler). Whatever a handler cannot take costs this
                // connection, not the pool process: an uncaught throw here
                // ends the fork and every miner on it.
                if (message === null || typeof message !== 'object') {
                    _this.emit('malformedMessage', line);
                    socket.destroy();
                    return;
                }
                try {
                    handleMessage(message);
                } catch {
                    _this.emit('malformedMessage', line);
                    socket.destroy();
                    return;
                }
            }
        }
        socket.on('close', () => _this.emit('socketDisconnect'));
        socket.on('error', (err: any) => {
            if (err.code !== 'ECONNRESET') _this.emit('socketError', err);
        });

        this.disconnect = function () {
            socket.destroy();
        };
    }
}

/**
 * Listens on the configured ports and keeps every connected miner supplied
 * with work. The pool wires authorization and share handling through events.
 */
class EthashStratumServer extends events.EventEmitter {
    [key: string]: any;

    constructor(options: EthashStratumOptions, authorizeFn: any) {
        super();
        const _this = this;
        const clients: Record<string, any> = {};
        const listeners: any[] = [];
        let currentWork: any = null;
        let timeoutTimer: any = null;
        let banPurgeTimer: any = null;
        const bannedIPs: Record<string, number> = {};
        const banning = options.banning || {};
        const takeExtraNonce: TakeExtraNonce =
            options.takeExtraNonce ||
            (async (agent) => ({
                extraNonce: randomExtraNonce(agent),
                owner: '',
                keep: async () => true
            }));
        // see the top of this file
        const ethProxyDifficulty = Math.min(
            ...Object.values(options.ports).map(({ diff }) => diff)
        );

        this.clients = clients;
        /** Per-port varDiff managers (exposed for tests). */
        this.varDiffs = {} as Record<string, any>;

        /**
         * (difficulty, work) -> { boundary: hex, difficulty }, provided by the
         * pool: the port boundary capped at the network's, and the difficulty
         * that leaves the miner at.
         */
        this.shareTargetFor = function (
            _difficulty: number,
            _work: any
        ): { boundary: string; difficulty: number } {
            throw new Error('shareTargetFor must be provided by the pool');
        };

        /*
         * While paused (shares cannot be recorded, see shareProcessor.ts) new
         * miners are turned away at connect, and pause() drops the connected
         * ones, so their mining software moves on to its other pools.
         */
        let paused = false;
        this.pause = function () {
            paused = true;
            for (const id of Object.keys(clients)) clients[id].disconnect();
        };
        this.resume = function () {
            paused = false;
        };

        this.addBannedIP = function (ip: string) {
            bannedIPs[ip] = Date.now();
        };
        this.isBanned = function (ip: string): boolean {
            if (!banning.enabled || !bannedIPs[ip]) return false;
            const banTimeMs = (banning.time || 600) * 1000;
            if (Date.now() - bannedIPs[ip] > banTimeMs) {
                delete bannedIPs[ip];
                return false;
            }
            return true;
        };

        /**
         * The Bitcoin stratum's ban policy: once a client has checkThreshold
         * shares, ban the IP when the invalid fraction is too high; otherwise
         * restart the window.
         */
        function checkBan(client: any) {
            if (!banning.enabled) return;
            const total = client.shares.valid + client.shares.invalid;
            if (total < (banning.checkThreshold || 500)) return;
            const invalidPercent = (client.shares.invalid / total) * 100;
            if (invalidPercent < (banning.invalidPercent || 50)) {
                client.shares = { valid: 0, invalid: 0 };
                return;
            }
            _this.addBannedIP(client.remoteAddress);
            _this.emit(
                'log',
                'warning',
                `Banned ${client.workerName || 'unauthorized'} [${
                    client.remoteAddress
                }]: ${invalidPercent.toFixed(0)}% of ${total} shares invalid`
            );
            client.disconnect();
        }

        function bindClient(client: any) {
            clients[client.id] = client;

            client.on('subscribe', function (agent: string, callback: any) {
                takeExtraNonce(agent).then(
                    function ({ extraNonce, owner, keep }) {
                        if (!clients[client.id]) return; // it has gone
                        client.extraNonceOwner = owner;
                        client.keepExtraNonce = keep;
                        client.difficulty = options.ports[client.port].diff;
                        _this.varDiffs[client.port]?.manageClient(client);
                        callback(extraNonce);
                    },
                    function (err: any) {
                        _this.emit(
                            'log',
                            'error',
                            `No extranonce for ${client.remoteAddress}: ${err.message}`
                        );
                        client.disconnect();
                    }
                );
            });

            client.on('login', function (creds: any, callback: any) {
                authorizeFn(
                    client.remoteAddress,
                    client.port,
                    creds.login,
                    creds.worker,
                    function (result: any) {
                        callback(result.authorized === true);
                        if (result.authorized) {
                            _this.emit('client.connected', client);
                            // Miners expect work immediately after logging in.
                            client.sendWork(currentWork);
                        }
                    }
                );
            });

            client.on('getWork', function (callback: any) {
                callback(currentWork);
            });

            client.on('submit', function (submission: any, callback: any) {
                _this.emit(
                    'share',
                    {
                        difficulty: client.difficulty,
                        ...submission,
                        extraNonceOwner: client.extraNonceOwner,
                        worker: client.workerName,
                        ip: client.remoteAddress,
                        port: client.port
                    },
                    function (accepted: boolean, error?: any) {
                        // Answer first: the miner should see the verdict before a
                        // ban cuts the socket.
                        callback(accepted, error);
                        client.shares[accepted ? 'valid' : 'invalid']++;
                        checkBan(client);
                    }
                );
            });

            client.on('socketDisconnect', function () {
                delete clients[client.id];
                _this.emit('client.disconnected', client);
            });
            client.on('floodDetected', () =>
                _this.emit(
                    'log',
                    'warning',
                    `Flooding from ${client.remoteAddress}; connection dropped`
                )
            );
            client.on('unsupportedMethod', (method: string, params: string) =>
                _this.emit(
                    'log',
                    'warning',
                    `Miner ${client.remoteAddress} asked for unsupported method ${method} ${params}`
                )
            );
            client.on('socketError', (err: any) =>
                _this.emit(
                    'log',
                    'warning',
                    `Socket error from ${client.remoteAddress}: ${err}`
                )
            );
            client.on('malformedMessage', (line: string) =>
                _this.emit(
                    'log',
                    'warning',
                    `Malformed message from ${client.remoteAddress}: ${line.slice(0, 80)}`
                )
            );
        }

        /** Broadcast fresh work to every authorized miner. */
        this.broadcastWork = function (work: any) {
            currentWork = work;
            for (const id of Object.keys(clients)) {
                const client = clients[id];
                if (client.authorized) client.sendWork(work);
            }
        };

        this.start = function (callback?: () => void) {
            const ports = Object.keys(options.ports);
            let pending = ports.length;
            if (!pending) return callback?.();

            for (const port of ports) {
                // Bitcoin-style variable difficulty: retarget each miner (of
                // EthereumStratum) toward varDiff.targetTime seconds per share;
                // the new difficulty reaches the miner with the next work.
                const varDiffConfig = options.ports[port].varDiff;
                if (varDiffConfig && varDiffConfig.minDiff > 0) {
                    const manager: any = new (VarDiff as any)(
                        port,
                        varDiffConfig
                    );
                    manager.on(
                        'newDifficulty',
                        function (client: any, newDiff: number) {
                            // Past the network difficulty the target is capped
                            // anyway, so hold the port difficulty there. varDiff
                            // only moves on submitted shares: a value far above
                            // the network would strand the miner once the
                            // network rose, with no share left to retarget on.
                            client.nextDifficulty = _this.shareTargetFor(
                                newDiff,
                                currentWork
                            ).difficulty;
                        }
                    );
                    _this.varDiffs[port] = manager;
                }
                const server = net.createServer(
                    { allowHalfOpen: false },
                    function (socket: any) {
                        if (
                            paused ||
                            _this.isBanned(normalizeIp(socket.remoteAddress))
                        ) {
                            socket.destroy();
                            return;
                        }
                        const client = new StratumClient({
                            socket,
                            port,
                            difficulty: ethProxyDifficulty,
                            shareTargetFor: (difficulty: number, work: any) =>
                                _this.shareTargetFor(difficulty, work)
                        });
                        bindClient(client);
                    }
                );
                listeners.push(server);
                // Dual-stack, so miners reaching the pool's AAAA record get in.
                // An unhandled EADDRINUSE would kill the worker and put the master
                // into a respawn loop; report it and keep serving the other ports.
                listenDualStack(
                    server,
                    parseInt(port),
                    function () {
                        if (--pending === 0) callback?.();
                    },
                    function (err: any) {
                        _this.emit(
                            'log',
                            'error',
                            err.code === 'EADDRINUSE'
                                ? `Stratum port ${port} is already in use — another pool instance is probably running (check pm2 list / ss -ltnp). Continuing without it.`
                                : `Stratum port ${port} failed to open: ${err.message || err}`
                        );
                        if (--pending === 0) callback?.();
                    }
                );
            }

            if (banning.enabled) {
                banPurgeTimer = setInterval(
                    function () {
                        const banTimeMs = (banning.time || 600) * 1000;
                        const now = Date.now();
                        for (const ip of Object.keys(bannedIPs)) {
                            if (now - bannedIPs[ip] > banTimeMs)
                                delete bannedIPs[ip];
                        }
                    },
                    (banning.purgeInterval || 300) * 1000
                );
                banPurgeTimer.unref?.();
            }

            // Drop miners that went away without closing the socket, and hold
            // the extranonces of the others.
            const timeout =
                (options.connectionTimeout || 600) * 1000 || CLIENT_TIMEOUT_MS;
            timeoutTimer = setInterval(function () {
                const now = Date.now();
                for (const client of Object.values(clients)) {
                    if (now - client.lastActivity > timeout)
                        client.disconnect();
                    else
                        client.keepExtraNonce?.().then(
                            (held: boolean) => held || client.disconnect(),
                            () => {} // Redis is away: in 30 seconds again
                        );
                }
            }, 30000);
            timeoutTimer.unref?.();
        };

        /** Stop listening and drop every client. */
        this.stop = function (callback?: () => void) {
            if (timeoutTimer) clearInterval(timeoutTimer);
            if (banPurgeTimer) clearInterval(banPurgeTimer);
            for (const id of Object.keys(clients)) clients[id].disconnect();
            let pending = listeners.length;
            if (!pending) return callback?.();
            for (const listener of listeners) {
                listener.close(() => {
                    if (--pending === 0) callback?.();
                });
            }
        };
    }
}

export { StratumClient };
export default EthashStratumServer;
