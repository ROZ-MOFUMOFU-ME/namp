import events from 'events';
import net from 'net';

import { listenDualStack, normalizeIp } from './netUtil.ts';
import VarDiff from './varDiff.ts';

/*
 * Ethash stratum server (eth-proxy dialect).
 *
 * Ethash miners do not speak the Bitcoin stratum in src/stratum.ts — there is
 * no extranonce, no coinbase and no merkle branch to send. The dialect
 * implemented here is eth-proxy, the one virtually every ethash miner
 * supports (ethminer, T-Rex, lolMiner, NBMiner, gminer, …):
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
 * The boundary sent to miners is the SHARE boundary derived from the port
 * difficulty, capped at the network boundary (src/ethashJobManager.ts) —
 * miners hash against what the pool asks of them, and the pool decides
 * separately whether a share also solved the block.
 */

const CLIENT_TIMEOUT_MS = 600000;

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
}

let clientCounter = 0;

/**
 * One connected miner. Frames newline-delimited JSON and answers the
 * eth-proxy methods; everything policy-related is delegated upward.
 */
class StratumClient extends events.EventEmitter {
    [key: string]: any;

    constructor(params: any) {
        super();
        const _this = this;
        const socket = params.socket;
        let buffer = '';

        this.id = `${++clientCounter}`;
        this.socket = socket; // varDiff reads socket.localPort
        this.remoteAddress = normalizeIp(socket.remoteAddress);
        this.port = params.port;
        this.difficulty = params.difficulty;
        this.authorized = false;
        this.workerName = null as string | null;
        this.lastActivity = Date.now();
        // Rolling accept/reject counts for the ban check.
        this.shares = { valid: 0, invalid: 0 };

        function send(payload: any) {
            if (socket.writable) socket.write(`${JSON.stringify(payload)}\n`);
        }
        this.send = send;

        /** Push work to the miner; id 0 marks an unsolicited job in eth-proxy. */
        this.sendWork = function (work: any, boundary: string) {
            if (!work) return;
            send({
                id: 0,
                jsonrpc: '2.0',
                result: [work.headerHash, work.seedHash, boundary]
            });
        };

        function handleMessage(message: any) {
            switch (message.method) {
                case 'eth_submitLogin': {
                    const login =
                        Array.isArray(message.params) &&
                        typeof message.params[0] === 'string'
                            ? message.params[0]
                            : '';
                    // eth-proxy puts the rig name in a top-level "worker" member
                    // of the login message; params[1] is the PASSWORD (usually
                    // "x"). Reading params[1] credited every lolMiner rig as
                    // "wallet.x" — found against the real miner, not in tests.
                    const worker =
                        typeof message.worker === 'string'
                            ? message.worker
                            : '';
                    _this.emit(
                        'login',
                        { login, worker },
                        function (authorized: boolean) {
                            _this.authorized = authorized;
                            // Miners send the wallet as the login and an optional
                            // rig name; the pool credits "wallet.rig".
                            _this.workerName = worker
                                ? `${login}.${worker}`
                                : login;
                            send({
                                id: message.id,
                                jsonrpc: '2.0',
                                result: authorized
                            });
                            if (!authorized) socket.destroy();
                        }
                    );
                    break;
                }
                case 'eth_getWork':
                    if (!_this.authorized) {
                        send({
                            id: message.id,
                            jsonrpc: '2.0',
                            error: { code: -1, message: 'unauthorized' }
                        });
                        return;
                    }
                    _this.emit(
                        'getWork',
                        function (work: any, boundary: string) {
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
                                result: [
                                    work.headerHash,
                                    work.seedHash,
                                    boundary
                                ]
                            });
                        }
                    );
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
                case 'eth_submitHashrate':
                    // Informational only; miners expect an acknowledgement.
                    _this.emit(
                        'hashrate',
                        (message.params && message.params[0]) || '0x0'
                    );
                    send({ id: message.id, jsonrpc: '2.0', result: true });
                    break;
                default:
                    // Surface the method name: miners that negotiate a different
                    // dialect (NiceHash's EthereumStratum/1.0.0, say) show up here
                    // rather than silently failing to connect.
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
        }

        socket.setEncoding('utf8');
        socket.setKeepAlive(true);
        // Miners send a handful of messages per second at most; anything wilder
        // is a scanner or a broken client, and it costs us verification work.
        let windowStart = Date.now();
        let windowCount = 0;
        const RATE_WINDOW_MS = 10000;
        const RATE_MAX = 600;

        socket.on('data', function (chunk: string) {
            _this.lastActivity = Date.now();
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
            buffer += chunk;
            if (buffer.length > 10240) {
                // A miner never sends this much; drop rather than buffer forever.
                buffer = '';
                socket.destroy();
                return;
            }
            let index: number;
            while ((index = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, index);
                buffer = buffer.slice(index + 1);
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
        });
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
        const boundaryFor = (client: any, work: any) =>
            _this.shareTargetFor(client.difficulty, work).boundary;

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
                            client.sendWork(
                                currentWork,
                                boundaryFor(client, currentWork)
                            );
                        }
                    }
                );
            });

            client.on('getWork', function (callback: any) {
                callback(currentWork, boundaryFor(client, currentWork));
            });

            client.on('submit', function (submission: any, callback: any) {
                _this.emit(
                    'share',
                    {
                        ...submission,
                        difficulty: client.difficulty,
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
                if (client.authorized) {
                    client.sendWork(work, boundaryFor(client, work));
                }
            }
        };

        this.start = function (callback?: () => void) {
            const ports = Object.keys(options.ports);
            let pending = ports.length;
            if (!pending) return callback?.();

            for (const port of ports) {
                // Bitcoin-style variable difficulty: retarget each miner toward
                // varDiff.targetTime seconds per share; the new boundary reaches
                // the miner with the next pushed job.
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
                            const held = _this.shareTargetFor(
                                newDiff,
                                currentWork
                            ).difficulty;
                            if (held === client.difficulty) return;
                            client.difficulty = held;
                            client.sendWork(
                                currentWork,
                                boundaryFor(client, currentWork)
                            );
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
                            difficulty: options.ports[port].diff
                        });
                        bindClient(client);
                        _this.varDiffs[port]?.manageClient(client);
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

            // Drop miners that went away without closing the socket.
            const timeout =
                (options.connectionTimeout || 600) * 1000 || CLIENT_TIMEOUT_MS;
            timeoutTimer = setInterval(function () {
                const now = Date.now();
                for (const id of Object.keys(clients)) {
                    if (now - clients[id].lastActivity > timeout)
                        clients[id].disconnect();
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
