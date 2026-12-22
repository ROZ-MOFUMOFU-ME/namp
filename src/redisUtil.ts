import { createClient, createSentinel } from 'redis';

/**
 * Where to ask for the current master when Redis runs under Sentinel. The
 * client then follows the master through failovers instead of staying on
 * one fixed host.
 */
export interface RedisSentinelConfig {
    /** The master's name in the Sentinels' config (`sentinel monitor <name> …`). */
    name: string;
    /** Sentinels to ask; two or three are plenty. */
    nodes: Array<{ host: string; port: number }>;
    /**
     * Sentinel answers with the addresses the Redis hosts use among
     * themselves (often private ones). Map each to an address this host can
     * reach, e.g. { "10.0.0.5": "203.0.113.5" }; the port is kept.
     */
    addressMap?: Record<string, string>;
    /** The Sentinels' own password (requirepass in sentinel.conf), if any. */
    password?: string;
}

export interface RedisConfig {
    /** Ignored when `sentinel` is set. */
    host: string;
    port: number;
    password?: string;
    sentinel?: RedisSentinelConfig;
}

/** For logs: "host:port", or the Sentinel master's name. */
export function describeRedis(redisConfig: RedisConfig) {
    return redisConfig.sentinel
        ? `Sentinel master ${redisConfig.sentinel.name}`
        : `${redisConfig.host}:${redisConfig.port}`;
}

/** Configs with the same key reach the same data, so may share a client. */
export function redisKey(redisConfig: RedisConfig) {
    const sentinel = redisConfig.sentinel;
    if (!sentinel) return `${redisConfig.host}:${redisConfig.port}`;
    const nodes = sentinel.nodes.map((node) => `${node.host}:${node.port}`);
    return `sentinel:${sentinel.name}@${nodes.sort().join(',')}`;
}

/*
 * node-redis v4+ requires an explicit connect() call and at least one
 * 'error' listener (a client without one crashes the process on the first
 * network error). Commands issued before the connection is ready are held
 * in the client's offline queue, which preserves the fire-and-forget
 * construction style the portal modules use.
 */
/** Warn once per endpoint rather than per pool fork. */
const warnedEndpoints = new Set<string>();

/**
 * An unauthenticated Redis reachable off-host holds the whole pool's share
 * ledger, balances and payment history in the open — anyone who can connect
 * can rewrite what miners are owed. Say so, loudly, once per endpoint.
 */
function isLoopback(host: string) {
    return (
        host === '127.0.0.1' ||
        host === 'localhost' ||
        host === '::1' ||
        host.startsWith('127.')
    );
}

function warnIfExposed(redisConfig: RedisConfig) {
    if (redisConfig.password) return;
    const hosts = redisConfig.sentinel
        ? redisConfig.sentinel.nodes.map((node) => String(node.host))
        : [String(redisConfig.host || '127.0.0.1')];
    if (hosts.every(isLoopback)) return;
    const endpoint = describeRedis(redisConfig);
    if (warnedEndpoints.has(endpoint)) return;
    warnedEndpoints.add(endpoint);
    console.warn(
        `[SECURITY] Redis at ${endpoint} is configured without a password and ` +
            'is not on loopback. It holds every share, balance and payment ' +
            'record for this pool. Set requirepass (and redis.password, or the ' +
            'REDIS_PASSWORD environment variable) and firewall the port to the ' +
            'pool hosts. See docs/security.md.'
    );
}

export function createRedisClient(
    redisConfig: RedisConfig,
    onError?: (err: unknown) => void
) {
    warnIfExposed(redisConfig);
    if (redisConfig.sentinel) {
        return createSentinelClient(
            redisConfig,
            redisConfig.sentinel,
            onError || function () {}
        );
    }
    const client = createClient({
        socket: {
            host: redisConfig.host,
            port: redisConfig.port
        },
        ...(redisConfig.password ? { password: redisConfig.password } : {})
    });
    client.on('error', onError || function () {});
    // connect() failures also arrive on the 'error' event
    client.connect().catch(function () {});
    return client;
}

/** How long to wait before asking the Sentinels again when none answered. */
export const SENTINEL_RETRY_MS = 5000;

/**
 * Map an address Sentinel reports ("host:port") through addressMap. Only
 * the host is mapped; an unmapped host is used as reported.
 */
export function mapSentinelAddress(
    address: string,
    addressMap: Record<string, string>
) {
    const colon = address.lastIndexOf(':');
    const mapped = addressMap[address.slice(0, colon)];
    if (mapped === undefined) return undefined;
    return { host: mapped, port: Number(address.slice(colon + 1)) };
}

function toError(err: unknown) {
    return err instanceof Error ? err : new Error(String(err));
}

/*
 * node-redis's Sentinel client asks the Sentinels for the master, connects to
 * it, and moves to the new master when Sentinel announces a switch
 * (switch-master), retrying a command that met a replica (READONLY) or a
 * dropped connection. Commands issued before the first connect finishes wait
 * for it.
 *
 * When no Sentinel answers that first connect, node-redis gives up and tears
 * the client down. A pool started while the Redis hosts are unreachable must
 * still find them later, as a plain client would, so keep asking until one
 * answers or the client is closed.
 */
function createSentinelClient(
    redisConfig: RedisConfig,
    sentinelConfig: RedisSentinelConfig,
    onError: (err: unknown) => void
) {
    const addressMap = sentinelConfig.addressMap || {};
    const sentinel = createSentinel({
        name: sentinelConfig.name,
        sentinelRootNodes: sentinelConfig.nodes.map((node) => ({
            host: String(node.host),
            port: Number(node.port)
        })),
        nodeAddressMap: (address: string) =>
            mapSentinelAddress(address, addressMap),
        ...(redisConfig.password
            ? { nodeClientOptions: { password: redisConfig.password } }
            : {}),
        ...(sentinelConfig.password
            ? { sentinelClientOptions: { password: sentinelConfig.password } }
            : {}),
        // Errors of the connections inside (a master that just went away, …)
        // reach onError like a plain client's would.
        passthroughClientErrorEvents: true
    });
    sentinel.on('error', function (err: unknown) {
        onError(toError(err));
    });

    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const connect = function () {
        retry = undefined;
        sentinel.connect().catch(function (err: unknown) {
            onError(toError(err));
            if (stopped) return;
            retry = setTimeout(connect, SENTINEL_RETRY_MS);
            retry.unref?.();
        });
    };
    for (const method of ['close', 'destroy'] as const) {
        const original = sentinel[method].bind(sentinel);
        sentinel[method] = function () {
            stopped = true;
            if (retry) clearTimeout(retry);
            return original();
        };
    }
    connect();
    return sentinel;
}

/** What createRedisClient() returns: a plain client, or a Sentinel-following one. */
export type RedisClient = ReturnType<typeof createRedisClient>;

type SentinelClient = ReturnType<typeof createSentinelClient>;

/** True when the client follows Sentinel: there a standby takes the master's place by itself. */
export function isSentinelClient(
    client: RedisClient
): client is SentinelClient {
    return typeof (client as any).getMasterNode === 'function';
}

/** A raw [command, arg, ...] on either kind of client. */
export function sendRawCommand(client: RedisClient, args: string[]) {
    // node-redis's Sentinel client takes an isReadonly flag first; false
    // sends the command to the master.
    return isSentinelClient(client)
        ? client.sendCommand(false, args)
        : client.sendCommand(args);
}

/*
 * Run an array of raw [command, arg, ...] tuples in a single MULTI/EXEC,
 * the calling convention the portal used with node-redis v3. Replies are
 * raw RESP values: commands like HGETALL yield a flat [field, value, ...]
 * array here, not an object (see flatRepliesToObject).
 */
export function execCommands(
    client: RedisClient,
    commands: Array<Array<string | number>>
) {
    if (isSentinelClient(client)) {
        const multi = client.multi();
        for (const args of commands) {
            multi.addCommand(false, args.map(String));
        }
        return multi.exec();
    }
    const multi = client.multi();
    for (const args of commands) {
        multi.addCommand(args.map(String));
    }
    return multi.exec();
}

/** A number as Redis reads it, too: not '1x' (parseFloat), ' 1' or '0b1'. */
export const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/* Convert a raw flat HGETALL reply ([field, value, ...]) into an object. */
export function flatRepliesToObject(reply: string[]): Record<string, string> {
    const obj: Record<string, string> = {};
    for (let i = 0; i < reply.length; i += 2) {
        obj[reply[i]] = reply[i + 1];
    }
    return obj;
}

/*
 * <coin>:blocksConfirmed only ever grows (VBC passed 100,000 members, Susucoin
 * 380,000), yet stats shows just the newest few. Reading the whole set on
 * every stats tick moved terabytes a week from the shared Redis to each pool
 * host, so confirmed blocks are also filed in a height-scored index trimmed
 * to the newest RECENT_CONFIRMED, and stats reads that instead.
 */
export const RECENT_CONFIRMED = 50;

export function recentConfirmedKey(coin: string) {
    return coin + ':blocksConfirmedRecent';
}

/* Block keys carry the height in their third field ("hash:tx:height:..."). */
function blockHeight(serialized: string) {
    return parseInt(serialized.split(':')[2], 10) || 0;
}

/* The commands that file confirmed blocks in the index and trim it. */
export function recentConfirmedCommands(coin: string, blocks: string[]) {
    if (!blocks.length) return [];
    const key = recentConfirmedKey(coin);
    return [
        [
            'zadd',
            key,
            ...blocks.flatMap((block) => [blockHeight(block), block])
        ],
        ['zremrangebyrank', key, 0, -(RECENT_CONFIRMED + 1)]
    ];
}

/**
 * Merge the newest blocks of the full set into the index. Stats does this
 * once per process, so blocks the payment processor never filed (a pool that
 * ran before the index existed, or a paying host still on an older version)
 * show up by the next restart at the latest. SSCAN keeps each reply small,
 * and two hosts doing this at once only add the same members twice.
 */
export async function fillRecentConfirmed(client: RedisClient, coin: string) {
    let newest: string[] = [];
    // A plain SSCAN loop: the Sentinel client has no sScanIterator.
    let cursor = '0';
    do {
        const reply = await client.sScan(coin + ':blocksConfirmed', cursor, {
            COUNT: 10000
        });
        cursor = String(reply.cursor);
        newest = newest
            .concat(reply.members)
            .sort((a, b) => blockHeight(b) - blockHeight(a))
            .slice(0, RECENT_CONFIRMED);
    } while (cursor !== '0');
    await execCommands(client, recentConfirmedCommands(coin, newest));
}
