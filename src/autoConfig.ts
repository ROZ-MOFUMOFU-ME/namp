import http from 'node:http';

import { isEthashAlgorithm } from './algoProperties.ts';
import type { Logger } from './logUtil.ts';

/*
 * Settings namp works out by itself, so that a pool config names only what a
 * person has to decide (addresses, ports, difficulties, payments). The master
 * settles them once at start, before it forks anything, so the pools, the
 * payment processor and the website all see the same values. A value written
 * in the config always wins; "auto", or no value at all, asks for this.
 *
 *   coin.blockTime         the chain's average block spacing over its last
 *                          1,000 blocks, read from the first of the pool's
 *                          daemons that answers (not for PoS/PoW chains: write
 *                          their PoW spacing)
 *   blockRefreshInterval   Bitcoin-type pools: a fifth of the block time,
 *                          1 to 5 s (Ethash pools keep their own default)
 *   p2p.host, p2p.port     the first daemon's host, and the port the daemon
 *                          that was asked listens on
 *   coin.getInfo, coin.noNetworkInfo, coin.noGetnetworkhashps
 *                          set for a daemon without getblockchaininfo,
 *                          getnetworkinfo or getnetworkhashps
 *
 * A daemon that cannot be reached at start leaves these at the old defaults
 * until the next start (a pool does not start without its daemon anyway).
 */

const RPC_TIMEOUT_MS = 10000;
const BLOCK_TIME_SPAN = 1000;

interface DaemonConfig {
    host?: string;
    port: number;
    user?: string;
    password?: string;
}

/** The daemon could not be asked: no connection, no answer, or not JSON-RPC. */
class Unreachable extends Error {}

/** The daemon answered with a JSON-RPC error. */
class RpcError extends Error {
    code: number;
    constructor(method: string, error: any) {
        super(`${method}: ${error?.message ?? JSON.stringify(error)}`);
        this.code = Number(error?.code);
    }
}

function rpc(
    daemon: DaemonConfig,
    method: string,
    params: unknown[] = []
): Promise<any> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: daemon.host ?? '127.0.0.1',
                port: daemon.port,
                method: 'POST',
                auth:
                    daemon.user === undefined
                        ? undefined
                        : `${daemon.user}:${daemon.password ?? ''}`,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body)
                },
                timeout: RPC_TIMEOUT_MS
            },
            (res) => {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    data += chunk;
                });
                res.on('end', () => {
                    let msg: any;
                    try {
                        msg = JSON.parse(data);
                    } catch {
                        reject(
                            new Unreachable(`${method}: HTTP ${res.statusCode}`)
                        );
                        return;
                    }
                    if (msg && msg.error)
                        reject(new RpcError(method, msg.error));
                    else resolve(msg ? msg.result : undefined);
                });
                res.on('close', () =>
                    reject(new Unreachable(`${method}: the answer broke off`))
                );
            }
        );
        req.on('timeout', () =>
            req.destroy(
                new Unreachable(`${method}: no answer in ${RPC_TIMEOUT_MS} ms`)
            )
        );
        req.on('error', (e) =>
            reject(
                e instanceof Unreachable
                    ? e
                    : new Unreachable(`${method}: ${e.message}`)
            )
        );
        req.end(body);
    });
}

/**
 * getblocktemplate polling interval (ms) for blockRefreshInterval "auto": a
 * fifth of the block time, kept between 1 and 5 seconds. Polling is the
 * fallback behind P2P and blocknotify, so the slow end is enough for
 * minute-long blocks, while a 5-second coin needs every second. An unknown
 * block time takes the slow end.
 */
export function autoBlockRefreshMs(blockTimeSeconds: unknown): number {
    const seconds = Number(blockTimeSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return 5000;
    return Math.min(5000, Math.max(1000, Math.round(seconds * 200)));
}

/**
 * The chain's block time in seconds (one decimal): the average spacing of its
 * last `span` blocks. Bitcoin-type daemons answer getblockcount, getblockhash
 * and getblock; Ethash ones eth_blockNumber and eth_getBlockByNumber.
 */
export async function measureBlockTime(
    daemon: DaemonConfig,
    ethash: boolean,
    span = BLOCK_TIME_SPAN
): Promise<number> {
    let height: number;
    let timeAt: (h: number) => Promise<number>;
    if (ethash) {
        height = parseInt(await rpc(daemon, 'eth_blockNumber'), 16);
        timeAt = async (h) => {
            const block = await rpc(daemon, 'eth_getBlockByNumber', [
                '0x' + h.toString(16),
                false
            ]);
            return parseInt(block.timestamp, 16);
        };
    } else {
        height = Number(await rpc(daemon, 'getblockcount'));
        timeAt = async (h) => {
            const hash = await rpc(daemon, 'getblockhash', [h]);
            return Number((await rpc(daemon, 'getblock', [hash])).time);
        };
    }
    const blocks = Math.min(span, height - 1);
    if (!(blocks >= 10)) throw new Error(`the chain has only ${height} blocks`);
    const seconds =
        ((await timeAt(height)) - (await timeAt(height - blocks))) / blocks;
    if (!Number.isFinite(seconds) || seconds <= 0)
        throw new Error('the block times do not add up');
    return Math.round(seconds * 10) / 10;
}

/**
 * Whether the chain mixes PoS blocks in (getdifficulty answers per kind).
 * Their spacing would make a PoW chain's measured block time too short.
 */
async function mixesPoS(daemon: DaemonConfig) {
    try {
        const difficulty = await rpc(daemon, 'getdifficulty');
        return (
            typeof difficulty === 'object' &&
            difficulty !== null &&
            'proof-of-stake' in difficulty
        );
    } catch (e) {
        if (e instanceof RpcError) return false;
        throw e;
    }
}

/** The first daemon that tells its height; without one the last. A single one is not asked. */
async function firstAnswering(daemons: DaemonConfig[], ethash: boolean) {
    for (const daemon of daemons.slice(0, -1)) {
        try {
            await rpc(daemon, ethash ? 'eth_blockNumber' : 'getblockcount');
            return daemon;
        } catch {
            // the next one
        }
    }
    return daemons[daemons.length - 1];
}

/** False only when the daemon answers "Method not found". */
async function hasMethod(daemon: DaemonConfig, method: string) {
    try {
        await rpc(daemon, method);
        return true;
    } catch (e) {
        if (e instanceof RpcError) return e.code !== -32601;
        throw e;
    }
}

/**
 * The P2P port the daemon listens on: the port of the addresses it
 * advertises, or else the local port most of its inbound peers came in on.
 */
async function daemonP2pPort(
    daemon: DaemonConfig,
    hasNetworkInfo: boolean
): Promise<number | undefined> {
    if (hasNetworkInfo) {
        const info = await rpc(daemon, 'getnetworkinfo');
        const port = Number(info?.localaddresses?.[0]?.port);
        if (port > 0) return port;
    }
    const seen = new Map<number, number>();
    const peers = await rpc(daemon, 'getpeerinfo');
    for (const peer of Array.isArray(peers) ? peers : []) {
        // addrbind is our own end of the socket; addrlocal what the peer says
        const local = peer.inbound && (peer.addrbind || peer.addrlocal);
        const match = /^(?:\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(String(local));
        const port = match ? Number(match[1]) : 0;
        if (port > 0) seen.set(port, (seen.get(port) ?? 0) + 1);
    }
    let best: number | undefined;
    for (const [port, count] of seen)
        if (best === undefined || count > seen.get(best)!) best = port;
    return best;
}

const isAuto = (value: unknown) =>
    value === undefined || value === null || value === '' || value === 'auto';

/** A number written in the config, or undefined for "auto" or nonsense. */
function given(value: unknown): number | undefined {
    if (isAuto(value)) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
}

/** The pool.ts compatibility flags and the method each one stands in for. */
const COMPAT_FLAGS: Array<[string, string]> = [
    ['getInfo', 'getblockchaininfo'],
    ['noNetworkInfo', 'getnetworkinfo'],
    ['noGetnetworkhashps', 'getnetworkhashps']
];

async function resolvePool(name: string, pool: any, logger: Logger) {
    const coin = pool.coin;
    const ethash = isEthashAlgorithm(coin.algorithm);
    const daemons: DaemonConfig[] = Array.isArray(pool.daemons)
        ? pool.daemons
        : [];
    const daemon: DaemonConfig | undefined = await firstAnswering(
        daemons,
        ethash
    );
    const p2p = !ethash && pool.p2p && pool.p2p.enabled ? pool.p2p : undefined;
    const notes: string[] = [];

    const blockTime = given(coin.blockTime);
    if (blockTime !== undefined && blockTime > 0) coin.blockTime = blockTime;
    else delete coin.blockTime;

    if (p2p && isAuto(p2p.host) && daemon) {
        p2p.host = daemons[0].host ?? '127.0.0.1';
        notes.push(`p2p host ${p2p.host}`);
    }

    if (daemon) {
        try {
            if (coin.blockTime === undefined) {
                if (
                    coin.networkHashFromDiff ||
                    (!ethash && (await mixesPoS(daemon)))
                ) {
                    logger.warning(
                        'Master',
                        name,
                        'PoS/PoW chain: its PoS blocks would shorten a measured block time, so set coin.blockTime to the PoW block spacing'
                    );
                } else {
                    try {
                        coin.blockTime = await measureBlockTime(daemon, ethash);
                        notes.push(
                            `block time ${coin.blockTime} s (last ${BLOCK_TIME_SPAN} blocks)`
                        );
                    } catch (e: any) {
                        if (e instanceof Unreachable) throw e;
                        logger.warning(
                            'Master',
                            name,
                            `Block time not measured (${e.message}); set coin.blockTime`
                        );
                    }
                }
            }
            if (!ethash) {
                for (const [flag, method] of COMPAT_FLAGS) {
                    if (!isAuto(coin[flag])) continue;
                    coin[flag] = !(await hasMethod(daemon, method));
                    if (coin[flag]) notes.push(`${flag} (no ${method})`);
                }
            }
            if (p2p && given(p2p.port) === undefined) {
                const port = await daemonP2pPort(daemon, !coin.noNetworkInfo);
                if (port) {
                    p2p.port = port;
                    notes.push(`p2p port ${port}`);
                } else {
                    logger.warning(
                        'Master',
                        name,
                        'p2p.port not found (the daemon advertises no address and has no inbound peers); set p2p.port'
                    );
                }
            }
        } catch (e: any) {
            logger.warning(
                'Master',
                name,
                e instanceof Unreachable
                    ? `Daemon not reachable for the automatic settings (${e.message}); they keep their defaults until the next start`
                    : `Automatic settings stopped at ${e.message}; the rest keep their defaults`
            );
        }
    }

    const interval = given(pool.blockRefreshInterval);
    if (ethash) {
        // ethashPool.ts polls eth_getWork at its own default
        if (interval === undefined) delete pool.blockRefreshInterval;
        else pool.blockRefreshInterval = interval;
    } else if (interval === undefined) {
        pool.blockRefreshInterval = autoBlockRefreshMs(coin.blockTime);
        notes.push(`template polling every ${pool.blockRefreshInterval} ms`);
    } else {
        pool.blockRefreshInterval = interval;
        if (interval > 0 && interval < 250)
            logger.warning(
                'Master',
                name,
                `blockRefreshInterval ${interval} ms asks the daemon for a block template ${Math.round(1000 / interval)} times a second from every fork; "auto" would poll every ${autoBlockRefreshMs(coin.blockTime)} ms`
            );
    }

    if (notes.length)
        logger.debug('Master', name, `Automatic settings: ${notes.join(', ')}`);
}

/**
 * Settle every "auto" (or missing) setting above for every pool, in place.
 * `configs` is the master's pool config map (init.ts buildPoolConfigs).
 * Never throws: a pool whose settings cannot be worked out starts with
 * what its config says.
 */
export async function resolveAutoSettings(
    configs: Record<string, any>,
    logger: Logger
): Promise<void> {
    await Promise.all(
        Object.keys(configs).map((name) =>
            resolvePool(name, configs[name], logger).catch((e: any) =>
                logger.error(
                    'Master',
                    name,
                    `Automatic settings failed (${e?.message ?? e}); the pool starts with its config as written`
                )
            )
        )
    );
}
