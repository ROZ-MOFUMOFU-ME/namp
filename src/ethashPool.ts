import events from 'events';

import daemonModule from './daemon.ts';
import EthashJobManager, {
    shareTargetFor,
    networkDifficultyOf,
    epochOf,
    DEFAULT_EPOCH_LENGTH
} from './ethashJobManager.ts';
import EthashStratumServer from './ethashStratum.ts';
import type { TakeExtraNonce } from './extraNonces.ts';
import { getReadableHashRateString } from './util.ts';

/*
 * Ethash pool: the daemon side of the Ethash/Etchash family.
 *
 * Where the Bitcoin-family pool polls getblocktemplate and builds a block,
 * an Ethash pool only relays sealed work and hands solutions back:
 *
 *   eth_getWork    -> [headerHash, seedHash, boundary, blockNumber]
 *   eth_submitWork <- [nonce, headerHash, mixHash] -> true when accepted
 *
 * With two or more daemons one gives the work and the others stand by
 * (daemon.ts). A solution goes to all of them: a node takes only solutions of
 * work that it has made itself, but nodes that mine to one address usually
 * make the same.
 *
 * Emits:
 *   started()                     once the daemon answered its first work
 *   newWork(work)                 the daemon moved to a new header
 *   share(shareData, accepted)    a validated submission; accepted is the
 *                                 daemon's eth_submitWork verdict for block
 *                                 candidates, undefined for ordinary shares
 *   log(severity, message)
 */

const DEFAULT_POLL_MS = 500;

/** RPC errors can carry the request/response objects, which cycle. */
function describe(error: any): string {
    if (!error) return String(error);
    if (typeof error === 'string') return error;
    if (error.message) return error.message;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

class EthashPool extends events.EventEmitter {
    [key: string]: any;

    constructor(
        options: any,
        authorizeFn: any,
        takeExtraNonce?: TakeExtraNonce
    ) {
        super();
        const _this = this;
        const emitLog = (text: string) => _this.emit('log', 'debug', text);
        const emitErrorLog = (text: string) => _this.emit('log', 'error', text);
        const emitSpecialLog = (text: string) =>
            _this.emit('log', 'special', text);

        let pollTimer: any = null;
        let stopped = false;
        let paused = false; // see pause()
        let moves = 0; // how often the pool has gone to another daemon
        let isFirst = true; // no work has come yet from the one in use
        const engaged = new Set<any>(); // see lookAt()

        this.options = options;
        this.authorizeFn = authorizeFn;

        this.jobManager = new EthashJobManager({
            epochLength: options.coin && options.coin.epochLength
        });
        this.jobManager.on('newWork', (work: any) =>
            _this.emit('newWork', work)
        );
        this.jobManager.on('log', (severity: string, message: string) =>
            _this.emit('log', severity, message)
        );

        this.daemon = new (daemonModule as any).interface(
            options.daemons,
            function (severity: string, message: string) {
                _this.emit('log', severity, message);
            },
            lookAt
        );
        this.daemon.on('moved', () => {
            moves++;
            isFirst = true;
            pollWork();
        });

        /**
         * Of use is a daemon (of several) that has work, and whose blocks pay
         * the pool's address. Resolves to the height of the work.
         */
        async function lookAt(ask: any, last: any, instance: any) {
            let work: any;
            try {
                work = await ask('eth_getWork', []);
            } catch (error: any) {
                // without a code it was the link, not a word of the daemon
                if (error.code === undefined) engaged.delete(instance);
                // it answers, but prepares no work: engageSealing() for this
                // one, once; the work comes with one of the next looks
                else if (!engaged.has(instance)) {
                    engaged.add(instance);
                    engageSealing(() => {}, instance);
                }
                throw error;
            }
            engaged.delete(instance);
            if (!Array.isArray(work) || work.length < 3)
                throw new Error('its answer to eth_getWork is no work');
            if (last === undefined)
                instance.chain = await ask('eth_chainId', []).catch(
                    (error: any) => {
                        // an old one does not know the question
                        if (error.code !== -32601) throw error;
                    }
                );
            if (options.address) {
                const etherbase = String(await ask('eth_coinbase', []));
                if (etherbase.toLowerCase() !== options.address.toLowerCase())
                    throw new Error(
                        `its blocks pay ${etherbase}, not the pool address ${options.address}`
                    );
            }
            // old ones give the work without its height
            return work[3] === undefined
                ? Number(await ask('eth_blockNumber', [])) + 1
                : Number(work[3]);
        }

        /** Ask the daemon for work; feeds the job manager and returns freshness. */
        function pollWork(callback?: (isNew: boolean) => void) {
            const asked = moves;
            _this.daemon.cmd(
                'eth_getWork',
                [],
                function (result: any) {
                    // too late: the pool works with another daemon now
                    if (asked !== moves) {
                        callback?.(false);
                        return;
                    }
                    if (result.error) {
                        emitErrorLog(
                            `eth_getWork failed: ${describe(result.error)}`
                        );
                        callback?.(false);
                        return;
                    }
                    const isNew = _this.jobManager.processWork(
                        result.response,
                        isFirst
                    );
                    // until the pool has the work of this one
                    isFirst &&=
                        _this.jobManager.currentWork?.headerHash !==
                        result.response?.[0];
                    callback?.(isNew);
                },
                true
            );
        }
        this.pollWork = pollWork;

        /**
         * Hand a solved share to the daemon (to all of them). eth_submitWork
         * answers with a plain boolean; anything else (or an RPC error) counts as
         * a rejection so a bad block is never recorded as found.
         */
        this.submitWork = function (
            share: { nonce: string; headerHash: string; mixHash: string },
            callback: (accepted: boolean) => void
        ) {
            const daemons = _this.daemon.instances;
            let open = daemons.length;
            let accepted = false;
            _this.daemon.cmdTo(
                daemons,
                'eth_submitWork',
                [share.nonce, share.headerHash, share.mixHash],
                function (result: any) {
                    if (accepted) return;
                    if (result.error) {
                        emitErrorLog(
                            `eth_submitWork failed: ${describe(result.error)}`
                        );
                    }
                    accepted = !result.error && result.response === true;
                    if (!accepted && --open > 0) return;
                    if (!accepted && !result.error) {
                        emitErrorLog(
                            `Block rejected by the daemon at height ${
                                _this.jobManager.currentWork?.height
                            }`
                        );
                    }
                    callback(accepted);
                },
                true
            );
        };

        /**
         * Validate a miner submission and, when it clears the network boundary,
         * relay it to the daemon.
         */
        this.processShare = function (
            submission: any,
            callback?: (r: any) => void
        ) {
            const result = _this.jobManager.processShare(submission);
            if (result.error) {
                _this.emit(
                    'share',
                    { ...submission, error: result.error[1] },
                    false
                );
                callback?.(result);
                return result;
            }

            if (!result.isBlockCandidate) {
                _this.emit('share', {
                    ...submission,
                    // Credited at the target the miner was given, which is the
                    // network difficulty when the port sits above it.
                    difficulty: result.difficulty,
                    isBlockCandidate: false,
                    isStale: result.isStale,
                    shareDiff: result.shareDiff,
                    height: result.work.height,
                    solution: result.solution
                });
                callback?.(result);
                return result;
            }

            // The work the share actually solved: with the recent-works window a
            // candidate can belong to a slightly older header, and the daemon
            // accepts solutions for any work it still remembers.
            const work = result.work;
            emitSpecialLog(`Block candidate found at height ${work.height}`);
            _this.submitWork(
                {
                    nonce: submission.nonce,
                    headerHash: work.headerHash,
                    mixHash: result.mixHash
                },
                function (accepted: boolean) {
                    if (accepted) {
                        emitSpecialLog(
                            `Block accepted by the daemon at height ${work.height}`
                        );
                        // A found block invalidates the current work immediately.
                        pollWork();
                    }
                    _this.emit(
                        'share',
                        {
                            ...submission,
                            difficulty: result.difficulty,
                            isBlockCandidate: true,
                            isStale: result.isStale,
                            shareDiff: result.shareDiff,
                            height: work.height,
                            solution: result.solution
                        },
                        accepted
                    );
                    callback?.({ ...result, accepted });
                }
            );
            return result;
        };

        /** Serve miners and route their submissions. */
        function startStratum(callback: () => void) {
            if (!options.ports || !Object.keys(options.ports).length) {
                emitLog(
                    'No stratum ports configured; running daemon-side only'
                );
                callback();
                return;
            }

            const server: any = new EthashStratumServer(
                {
                    ports: options.ports,
                    connectionTimeout: options.connectionTimeout,
                    banning: options.banning,
                    takeExtraNonce
                },
                authorizeFn
            );
            if (paused) server.pause();
            // Miners hash against their SHARE boundary: the port difficulty,
            // capped at the network's so no block solution goes unsubmitted.
            // Cached per (difficulty, network boundary) — every miner on a port
            // asks for the same pair on each broadcast — and reset rather than
            // left to grow with the chain.
            const targets = new Map<
                string,
                { boundary: string; difficulty: number }
            >();
            server.shareTargetFor = function (difficulty: number, work: any) {
                const key = `${difficulty}@${work?.boundary || ''}`;
                let target = targets.get(key);
                if (!target) {
                    const t = shareTargetFor(difficulty, work);
                    target = {
                        boundary: '0x' + t.boundary.toString('hex'),
                        difficulty: t.difficulty
                    };
                    if (targets.size >= 1024) targets.clear();
                    targets.set(key, target);
                }
                return target;
            };

            server.on('log', (severity: string, message: string) =>
                _this.emit('log', severity, message)
            );
            server.on('client.connected', (client: any) =>
                emitLog(
                    `Miner connected: ${client.workerName} (${client.remoteAddress}), ${client.dialect}`
                )
            );
            server.on('share', function (submission: any, respond: any) {
                // at once, also when it solves a block and a daemon takes its time
                const { error } = _this.processShare(submission);
                respond(!error, error);
            });

            _this.on('newWork', (work: any) => server.broadcastWork(work));
            // The first work arrived before this server existed; seed it so the
            // miner that logs in next gets a job instead of waiting for a block.
            server.broadcastWork(_this.jobManager.currentWork);

            _this.stratumServer = server;
            server.start(function () {
                emitLog(
                    `Stratum listening on ${Object.keys(options.ports).join(', ')}`
                );
                callback();
            });
        }

        /**
         * A port whose difficulty (or varDiff floor) sits above the network's is
         * capped there at run time, so nothing is lost — but it was sized for a
         * bigger chain than this one, and the operator should know.
         */
        function warnPortsAboveNetwork() {
            const network = networkDifficultyOf(_this.jobManager.currentWork);
            if (!(network > 0) || !options.ports) return;
            const high = Object.keys(options.ports).filter(function (port) {
                const cfg = options.ports[port] || {};
                const floor =
                    cfg.varDiff && cfg.varDiff.minDiff > 0
                        ? Math.min(cfg.diff, cfg.varDiff.minDiff)
                        : cfg.diff;
                return floor > network;
            });
            if (!high.length) return;
            _this.emit(
                'log',
                'warning',
                `Port difficulty above the network's (${Math.round(network)}) ` +
                    `on ${high.join(', ')}: shares there are capped at the ` +
                    'network difficulty until it catches up. Lower diff (and ' +
                    'varDiff.minDiff) to match the chain.'
            );
        }

        /**
         * open-ethereum-pool-style self-configuration: when the node was started
         * without --mine/--miner.etherbase, engage its sealer over the miner RPC
         * API instead of demanding command-line flags. miner_start(0) prepares
         * work without the node competing for it. Needs "miner" in --http.api;
         * degrades to the flag guidance below when it is not exposed.
         */
        function engageSealing(
            callback: (engaged: boolean) => void,
            instance = _this.daemon.inUse()
        ) {
            if (!options.address) return callback(false);
            _this.daemon.cmdTo(
                [instance],
                'miner_setEtherbase',
                [options.address],
                function (result: any) {
                    if (result.error) {
                        emitLog(
                            'miner API not exposed; cannot self-configure sealing'
                        );
                        return callback(false);
                    }
                    _this.daemon.cmdTo(
                        [instance],
                        'miner_start',
                        [0],
                        function (startResult: any) {
                            if (startResult.error) return callback(false);
                            emitSpecialLog(
                                `Engaged the daemon's sealer via the miner API ` +
                                    `(etherbase ${options.address}, 0 local threads)`
                            );
                            callback(true);
                        }
                    );
                }
            );
        }

        /**
         * The startup banner, in the same shape the Bitcoin-family pool prints —
         * with the figures that matter for an Ethash chain: epoch (the DAG the
         * miners must build), the etherbase every block reward is paid to, and
         * the daemon's identity.
         */
        function outputPoolInfo(callback: () => void) {
            const startMessage = `Ethash Pool Server Started for ${
                options.coin.name
            } [${String(options.coin.symbol).toUpperCase()}] {${
                options.coin.algorithm
            }}`;
            if (process.env.forkId && process.env.forkId !== '0') {
                emitLog(startMessage);
                callback();
                return;
            }
            const rpc = (method: string, params: any[]) =>
                new Promise<any>(function (resolve) {
                    _this.daemon.cmd(
                        method,
                        params,
                        (r: any) => resolve(r.error ? null : r.response),
                        true
                    );
                });
            Promise.all([
                rpc('eth_chainId', []),
                rpc('net_peerCount', []),
                rpc('eth_getBlockByNumber', ['latest', false]),
                rpc('web3_clientVersion', []),
                rpc('eth_coinbase', [])
            ]).then(function ([
                chainId,
                peers,
                latest,
                clientVersion,
                coinbase
            ]) {
                const work = _this.jobManager.currentWork;
                const difficulty =
                    latest && latest.difficulty
                        ? parseInt(latest.difficulty, 16)
                        : null;
                const blockTime = options.coin.blockTime || 13;
                const epochLen =
                    options.coin.epochLength || DEFAULT_EPOCH_LENGTH;
                const feePercent = Object.keys(
                    options.rewardRecipients || {}
                ).reduce(function (total, address) {
                    return (
                        total +
                        (parseFloat(options.rewardRecipients[address]) || 0)
                    );
                }, 0);

                // Label/value pairs padded to a common width. Hand-counted tabs
                // put "Daemon:" a stop short of everything else — spaces do not
                // depend on how wide a tab happens to be, and stay aligned when
                // someone adds a field.
                const fields: Array<[string, string]> = [
                    [
                        'Chain ID',
                        chainId !== null ? String(parseInt(chainId, 16)) : '—'
                    ],
                    ['Current Block Height', String(work.height)],
                    [
                        'Current Epoch',
                        `${epochOf(work.height, epochLen)} (length ${epochLen})`
                    ],
                    [
                        'Current Connect Peers',
                        peers !== null ? String(parseInt(peers, 16)) : '—'
                    ],
                    [
                        'Network Difficulty',
                        difficulty !== null ? String(difficulty) : '—'
                    ],
                    [
                        'Network Hash Rate',
                        difficulty !== null
                            ? getReadableHashRateString(difficulty / blockTime)
                            : '—'
                    ],
                    ['Etherbase', coinbase || '—'],
                    ['Daemon', clientVersion || '—'],
                    [
                        'Stratum Port(s)',
                        Object.keys(options.ports || {}).join(', ') || '—'
                    ],
                    ['Pool Fee Percent', `${feePercent}%`],
                    [
                        'Payment Processing',
                        options.paymentProcessing &&
                        options.paymentProcessing.enabled
                            ? `enabled (${
                                  options.paymentProcessing.paymentMode ||
                                  'prop'
                              }, minConf ${options.paymentProcessing.minConf || 120})`
                            : 'disabled'
                    ]
                ];
                if (
                    typeof options.blockRefreshInterval !== 'number' ||
                    options.blockRefreshInterval > 0
                ) {
                    fields.push([
                        'Work polling every',
                        `${
                            typeof options.blockRefreshInterval === 'number'
                                ? options.blockRefreshInterval
                                : DEFAULT_POLL_MS
                        } ms`
                    ]);
                }
                const width =
                    Math.max(...fields.map(([label]) => label.length)) + 2;
                const infoLines = [
                    startMessage,
                    ...fields.map(
                        ([label, value]) =>
                            `${(label + ':').padEnd(width)}${value}`
                    )
                ];
                emitSpecialLog(infoLines.join('\n\t\t\t\t\t\t'));
                callback();
            });
        }

        this.start = function () {
            // No Bitcoin-style liveness probe here: daemon.init()'s check calls
            // getnetworkinfo, which geth-family nodes do not implement. For an
            // Ethash chain the first eth_getWork answer *is* the proof of life.
            // (With several daemons init() starts the looks at them instead.)
            _this.daemon.on('error', (message: any) =>
                emitErrorLog(describe(message))
            );

            let attempts = 0;
            let sealingTried = false;
            const tryStart = function () {
                if (stopped) return;
                pollWork(function () {
                    if (stopped) return;
                    if (!_this.jobManager.currentWork) {
                        if (!sealingTried) {
                            sealingTried = true;
                            engageSealing(() => setTimeout(tryStart, 1000));
                            return;
                        }
                        if (++attempts === 5) {
                            emitErrorLog(
                                'Could not get work from the daemon(s). geth-family ' +
                                    'nodes only prepare sealing work while the miner ' +
                                    'is engaged: either expose the miner API ' +
                                    '(--http.api eth,net,web3,miner) and set the ' +
                                    'pool address so NAMP engages it itself, or run ' +
                                    'the node with --mine --miner.threads=0 ' +
                                    '--miner.etherbase <address>.'
                            );
                            // of several another one may still take over
                            if (options.daemons.length === 1) return;
                        }
                        setTimeout(tryStart, 1000);
                        return;
                    }

                    const interval =
                        typeof options.blockRefreshInterval === 'number'
                            ? options.blockRefreshInterval
                            : DEFAULT_POLL_MS;
                    if (interval > 0) {
                        pollTimer = setInterval(() => {
                            if (!stopped) pollWork();
                        }, interval);
                        emitLog(`Work polling every ${interval} ms`);
                    } else {
                        emitLog('Work polling has been disabled');
                    }
                    startStratum(function () {
                        outputPoolInfo(function () {
                            warnPortsAboveNetwork();
                            _this.emit('started');
                        });
                    });
                });
            };
            if (options.daemons.length > 1) {
                _this.daemon.once('online', tryStart);
                _this.daemon.init();
            } else tryStart();
        };

        /** Stop polling and close the stratum server. */
        this.stop = function (callback?: () => void) {
            stopped = true;
            _this.daemon.stop();
            if (pollTimer) clearInterval(pollTimer);
            pollTimer = null;
            if (_this.stratumServer) _this.stratumServer.stop(callback);
            else callback?.();
        };

        /*
         * The pool worker pauses the pool while shares cannot be recorded
         * (shareProcessor.ts): the stratum turns miners away until resume().
         * A stratum started later starts in the current state.
         */
        this.pause = function () {
            paused = true;
            _this.stratumServer?.pause();
        };
        this.resume = function () {
            paused = false;
            _this.stratumServer?.resume();
        };
    }
}

export function createEthashPool(
    options: any,
    authorizeFn: any,
    takeExtraNonce?: TakeExtraNonce
) {
    return new EthashPool(options, authorizeFn, takeExtraNonce);
}

export default EthashPool;
