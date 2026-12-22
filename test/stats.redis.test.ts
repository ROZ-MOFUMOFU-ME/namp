import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from 'redis';

import Stats from '../src/stats.ts';
import {
    PENDING_BLOCKS_SCRIPT,
    readPendingBlocks,
    readShareWindow,
    RECENT_PENDING,
    SHARE_WINDOW_SCRIPT
} from '../src/statsUtil.ts';

/*
 * Integration tests for stats.getGlobalStats against a real Redis.
 *
 * This is the aggregation every API consumer and the website read; it turns
 * the raw keys shareProcessor writes into pool/worker/global hashrates. The
 * arithmetic (share sums, the 2^32/multiplier scaling, window pruning, the
 * global rollup) had no coverage — notably global.hashrate, which sat at 0
 * for years because the rollup line was missing.
 *
 * Same contract as shareProcessor.redis.test.ts: needs a Redis on
 * REDIS_TEST_PORT (default 6399), skips itself when none is reachable, and CI
 * provides one. Loading stats pulls in stratum-pool's algorithm table (and
 * with it the native addon), which the workspace install builds anyway.
 */

const PORT = Number(process.env.REDIS_TEST_PORT || 6399);
const HOST = process.env.REDIS_TEST_HOST || '127.0.0.1';
const COIN = 'statscoin';
const WINDOW = 600; // portalConfig.website.stats.hashrateWindow

const silentLogger: any = {
    debug: () => {},
    warning: () => {},
    error: () => {},
    special: () => {}
};

let redis: any;
let available = false;
let stats: any;

/** Test files share one Redis and run in parallel; only clear our own keys.
 *  statHistory is written by this suite alone, so it is ours to reset. */
async function clearOwnKeys() {
    const keys = await redis.keys(`${COIN}:*`);
    keys.push('statHistory');
    await redis.del(keys);
}

before(async () => {
    redis = createClient({
        socket: { host: HOST, port: PORT, reconnectStrategy: false }
    });
    redis.on('error', () => {});
    try {
        await redis.connect();
        available = true;
    } catch {
        return;
    }
    await clearOwnKeys();

    const now = (Date.now() / 1000) | 0;
    // Hashrate entries as shareProcessor writes them: diff:worker:ms scored by
    // seconds. Alice has 16 valid + 8 invalid, Bob 4 valid. The stale entry
    // sits outside the window and must be pruned, not counted.
    await redis.zAdd(`${COIN}:hashrate`, [
        { score: now, value: '16:Alice.rig1:1111' },
        { score: now, value: '-8:Alice.rig1:2222' },
        { score: now, value: '4:Bob.rig1:3333' },
        { score: now - WINDOW - 60, value: '32:Stale.rig9:4444' }
    ]);
    await redis.hSet(`${COIN}:stats`, {
        validShares: '100',
        invalidShares: '5',
        validBlocks: '2',
        totalPaid: '12.5',
        networkHash: '86000000',
        networkDiff: '0.02',
        networkBlocks: '4321',
        networkConnections: '8'
    });
    // Block keys carry the height in the third field; pending must come back
    // sorted by height, newest first.
    await redis.sAdd(`${COIN}:blocksPending`, [
        'hashA:txA:10:Alice.rig1:1111',
        'hashB:txB:12:Bob.rig1:2222'
    ]);
    await redis.hSet(`${COIN}:blocksPendingConfirms`, { hashA: '3' });
    await redis.sAdd(`${COIN}:blocksConfirmed`, [
        'hashC:txC:5:Alice.rig1:3333'
    ]);
    await redis.hSet(`${COIN}:shares:roundCurrent`, {
        'Alice.rig1': '16',
        'Bob.rig1': '4'
    });
    await redis.hSet(`${COIN}:shares:timesCurrent`, { 'Alice.rig1': '120' });

    stats = new (Stats as any)(
        silentLogger,
        {
            redis: { host: HOST, port: PORT },
            website: {
                stats: { hashrateWindow: WINDOW, historicalRetention: 3600 }
            }
        },
        {
            [COIN]: {
                coin: {
                    name: COIN,
                    symbol: 'tst',
                    algorithm: 'sha256',
                    blockTime: 60
                },
                redis: { host: HOST, port: PORT }
            }
        }
    );
    await new Promise<void>((resolve) => stats.getGlobalStats(resolve));
});

after(async () => {
    if (stats) await stats.shutdown();
    if (available) {
        await clearOwnKeys();
        await redis.quit();
    }
});

// sha256 has multiplier 1, so one unit of share difficulty represents 2^32
// hashes; the window turns that into a rate.
const HASHRATE = (Math.pow(2, 32) * 20) / WINDOW;

test('aggregates pool hashrate from the valid shares in the window', (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const pool = stats.stats.pools[COIN];

    assert.equal(pool.hashrate, HASHRATE);
    assert.equal(
        pool.hashrateString,
        stats.getReadableHashRateString(HASHRATE)
    );
    // The stale entry is pruned inside the same MULTI before the window is
    // read, so its worker never materialises.
    assert.equal(pool.workerCount, 2);
    assert.equal(pool.minerCount, 2);
});

test('prunes hashrate entries older than the window from redis', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const remaining = await redis.zRange(`${COIN}:hashrate`, 0, -1);
    assert.equal(remaining.length, 3, 'the stale entry must be deleted');
    assert.ok(!remaining.some((entry: string) => entry.includes('Stale')));
});

test('builds per-worker and per-miner stats with invalid shares separated', (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const { workers, miners } = stats.stats.pools[COIN];

    assert.equal(workers['Alice.rig1'].shares, 16);
    assert.equal(workers['Alice.rig1'].invalidshares, 8);
    assert.equal(
        workers['Alice.rig1'].hashrate,
        (Math.pow(2, 32) * 16) / WINDOW
    );
    assert.equal(workers['Bob.rig1'].shares, 4);
    assert.equal(workers['Bob.rig1'].invalidshares, 0);
    // Miners are keyed by address (the part before the dot).
    assert.equal(miners.Alice.shares, 16);
    assert.equal(miners.Bob.shares, 4);
    assert.equal(
        workers['Stale.rig9'],
        undefined,
        'pruned entries leave no worker behind'
    );
});

test('rolls pools up into global and per-algorithm totals', (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const { global: globalStats, algos } = stats.stats;

    assert.equal(globalStats.workers, 2);
    // The regression that started this whole stack of work: global.hashrate
    // must be the sum of the pool hashrates, not the initial 0.
    assert.equal(globalStats.hashrate, HASHRATE);
    assert.equal(algos.sha256.hashrate, HASHRATE);
    assert.equal(algos.sha256.workers, 2);
    assert.equal(
        algos.sha256.hashrateString,
        stats.getReadableHashRateString(HASHRATE)
    );
});

test('carries the daemon stats and block sets through', (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const pool = stats.stats.pools[COIN];

    assert.equal(pool.poolStats.validShares, '100');
    assert.equal(pool.poolStats.networkHash, '86000000');
    assert.equal(pool.blocks.pending, 2);
    assert.equal(pool.blocks.confirmed, 1);
    assert.equal(pool.blocks.orphaned, 0);
    // Pending blocks come back sorted by height, newest first.
    assert.deepEqual(pool.pending.blocks, [
        'hashB:txB:12:Bob.rig1:2222',
        'hashA:txA:10:Alice.rig1:1111'
    ]);
    assert.deepEqual(pool.pending.confirms, { hashA: '3' });
});

test('summarises the current round and PPLNT times', (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const pool = stats.stats.pools[COIN];

    assert.equal(pool.shareCount, 20);
    assert.equal(pool.maxRoundTime, 120);
    assert.equal(pool.workers['Alice.rig1'].currRoundShares, 16);
});

test('persists the snapshot to statHistory and serialises statsString', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const history = await redis.zRange('statHistory', 0, -1);
    assert.equal(history.length, 1, 'one snapshot per getGlobalStats run');

    const snapshot = JSON.parse(stats.statsString);
    assert.equal(snapshot.pools[COIN].hashrate, HASHRATE);
    // The heavy per-block/per-miner detail is stripped from the history copy.
    assert.equal(snapshot.pools[COIN].pending, undefined);
    assert.equal(snapshot.pools[COIN].miners, undefined);
});

test('an ethash coin gets hash-counted hashrate instead of a crash', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    // Ethash algorithms are deliberately absent from the Bitcoin-style algo
    // table, and stats used to crash the whole website process on them
    // (algos[algorithm].multiplier of undefined). Their share difficulty
    // already counts hashes, so no 2^32 scaling applies either.
    const ETH_COIN = 'ethstatstest';
    const ethKeys = await redis.keys(`${ETH_COIN}:*`);
    if (ethKeys.length) await redis.del(ethKeys);

    const now = (Date.now() / 1000) | 0;
    await redis.zAdd(`${ETH_COIN}:hashrate`, [
        { score: now, value: '100000000:0xwallet.rig1:1111' },
        { score: now, value: '100000000:0xwallet.rig1:2222' }
    ]);

    const ethStats: any = new (Stats as any)(
        silentLogger,
        {
            redis: { host: HOST, port: PORT },
            website: {
                stats: { hashrateWindow: WINDOW, historicalRetention: 3600 }
            }
        },
        {
            [ETH_COIN]: {
                coin: {
                    name: ETH_COIN,
                    symbol: 'vbc',
                    algorithm: 'ethash',
                    blockTime: 12
                },
                redis: { host: HOST, port: PORT }
            }
        }
    );
    try {
        await new Promise<void>((resolve) => ethStats.getGlobalStats(resolve));
        const pool = ethStats.stats.pools[ETH_COIN];
        assert.equal(
            pool.hashrate,
            (2 * 100000000) / WINDOW,
            'share difficulty counts hashes directly for ethash'
        );
    } finally {
        await ethStats.shutdown();
        const leftover = await redis.keys(`${ETH_COIN}:*`);
        if (leftover.length) await redis.del(leftover);
    }
});

test('confirmed blocks come from the capped index, their count from the set', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    // blocksConfirmed only grows; reading all of it every tick is what moved
    // terabytes a week to every pool host.
    const BIG_COIN = 'recentstatstest';
    const clearBigCoin = async () => {
        const keys = await redis.keys(`${BIG_COIN}:*`);
        if (keys.length) await redis.del(keys);
    };
    await clearBigCoin();
    const block = (height: number) =>
        `hash${height}:tx${height}:${height}:Alice.rig1:${1000 + height}`;
    await redis.sAdd(
        `${BIG_COIN}:blocksConfirmed`,
        Array.from({ length: 60 }, (_, i) => block(i + 1))
    );

    const bigStats: any = new (Stats as any)(
        silentLogger,
        {
            redis: { host: HOST, port: PORT },
            website: {
                stats: { hashrateWindow: WINDOW, historicalRetention: 3600 }
            }
        },
        {
            [BIG_COIN]: {
                coin: {
                    name: BIG_COIN,
                    symbol: 'big',
                    algorithm: 'sha256',
                    blockTime: 60
                },
                redis: { host: HOST, port: PORT }
            }
        }
    );
    try {
        await new Promise<void>((resolve) => bigStats.getGlobalStats(resolve));
        let pool = bigStats.stats.pools[BIG_COIN];
        assert.equal(pool.blocks.confirmed, 60);
        assert.equal(pool.confirmed.blocks.length, 50);
        assert.equal(pool.confirmed.blocks[0], block(60), 'newest first');
        assert.equal(pool.confirmed.blocks[49], block(11));

        // Later ticks read the index alone: a block filed there shows up,
        // one put only in the set does not, as the set is not read again.
        await redis.zAdd(`${BIG_COIN}:blocksConfirmedRecent`, {
            score: 61,
            value: block(61)
        });
        await redis.sAdd(`${BIG_COIN}:blocksConfirmed`, block(62));
        await new Promise<void>((resolve) => bigStats.getGlobalStats(resolve));
        pool = bigStats.stats.pools[BIG_COIN];
        assert.equal(pool.confirmed.blocks[0], block(61));
        assert.equal(pool.confirmed.blocks.length, 50);
        assert.equal(
            pool.blocks.confirmed,
            61,
            'the count still comes from the set'
        );
    } finally {
        await bigStats.shutdown();
        await clearBigCoin();
    }
});

/* How stats summed the window before SHARE_WINDOW_SCRIPT, kept as the
   reference the script has to match. */
function oldWindowSums(entries: string[]) {
    const workers: Record<string, any> = {};
    const miners: Record<string, any> = {};
    let shares = 0;
    for (const ins of entries) {
        const parts = ins.split(':');
        const workerShares = parseFloat(parts[0]);
        const miner = parts[1].split('.')[0];
        const worker = parts[1];
        const diff = Number(Math.abs(Number(parts[0])).toPrecision(6));
        if (workerShares > 0) {
            shares += workerShares;
            if (worker in workers) {
                workers[worker].shares += workerShares;
                workers[worker].diff = diff;
            } else {
                workers[worker] = {
                    diff,
                    shares: workerShares,
                    invalidshares: 0
                };
            }
            if (miner in miners) miners[miner].shares += workerShares;
            else miners[miner] = { shares: workerShares, invalidshares: 0 };
        } else {
            if (worker in workers) {
                workers[worker].invalidshares -= workerShares;
                workers[worker].diff = diff;
            } else {
                workers[worker] = {
                    diff,
                    shares: 0,
                    invalidshares: -workerShares
                };
            }
            if (miner in miners) miners[miner].invalidshares -= workerShares;
            else miners[miner] = { shares: 0, invalidshares: -workerShares };
        }
    }
    return { shares, workers, miners };
}

test('the window is summed inside Redis to the same numbers, and every reply lands in its place', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    // An ethash coin with fractional and huge diffs, invalid shares, a
    // worker with no dot and one with two, and a worker whose shares are
    // all invalid. The other keys check the reply offsets after the two
    // scripts replaced three commands.
    const SUM_COIN = 'windowstatstest';
    const clearSumCoin = async () => {
        const keys = await redis.keys(`${SUM_COIN}:*`);
        if (keys.length) await redis.del(keys);
    };
    await clearSumCoin();
    const now = (Date.now() / 1000) | 0;
    const names = [
        '0xAlice.rig1',
        '0xAlice.rig2',
        '0xBob.rig1',
        'Carol',
        'Dave.rig.a',
        'Erin.rig1'
    ];
    const diffs = [
        2000000000, 44000000000, 0.1, 1e-7, 0.000123, 99000000000, 3.3,
        -2000000000, -0.25
    ];
    const entries: Array<{ score: number; value: string }> = [];
    for (let i = 0; i < 400; i++) {
        entries.push({
            score: now - (i % 500),
            value: `${diffs[(i * 7) % diffs.length]}:${names[i % names.length]}:${1000000 + i}`
        });
    }
    entries.push({ score: now - 3, value: '-44000000000:Frank.rig1:1' });
    entries.push({ score: now - 2, value: '-0.5:Frank.rig1:2' });
    for (let i = 0; i < 20; i++) {
        entries.push({
            score: now - WINDOW - 100,
            value: `5:Stale.rig${i}:${i}`
        });
    }
    await redis.zAdd(`${SUM_COIN}:hashrate`, entries);
    const inWindow = await redis.zRangeByScore(
        `${SUM_COIN}:hashrate`,
        now - WINDOW,
        '+inf'
    );
    const expected = oldWindowSums(inWindow);

    const blocks = (height: number) =>
        `hash${height}:tx${height}:${height}:0xAlice.rig1:${2000 + height}`;
    await redis.sAdd(
        `${SUM_COIN}:blocksPending`,
        Array.from({ length: 230 }, (_, i) => blocks(i + 1))
    );
    const confirms: Record<string, string> = { hashGone: '99' };
    for (let h = 1; h <= 230; h++) confirms[`hash${h}`] = String(h % 7);
    await redis.hSet(`${SUM_COIN}:blocksPendingConfirms`, confirms);
    await redis.hSet(`${SUM_COIN}:shares:roundCurrent`, {
        '0xAlice.rig1': '16'
    });
    await redis.hSet(`${SUM_COIN}:shares:timesCurrent`, {
        '0xAlice.rig1': '300'
    });
    await redis.zAdd(`${SUM_COIN}:payments`, {
        score: 1,
        value: JSON.stringify({ time: 1, paid: 5 })
    });
    await redis.hSet(`${SUM_COIN}:pps:stats`, { float: '1.5', paused: '1' });
    await redis.hSet(`${SUM_COIN}:walletBalance`, {
        balance: '42.5',
        time: '1'
    });
    await redis.hSet(`${SUM_COIN}:smpps:stats`, {
        budget: '3',
        paidTotal: '4',
        paused: '1'
    });

    const sumStats: any = new (Stats as any)(
        silentLogger,
        {
            redis: { host: HOST, port: PORT },
            website: {
                stats: { hashrateWindow: WINDOW, historicalRetention: 3600 }
            }
        },
        {
            [SUM_COIN]: {
                coin: {
                    name: SUM_COIN,
                    symbol: 'vbc',
                    algorithm: 'ethash',
                    blockTime: 12
                },
                redis: { host: HOST, port: PORT }
            }
        }
    );
    try {
        await new Promise<void>((resolve) => sumStats.getGlobalStats(resolve));
        const pool = sumStats.stats.pools[SUM_COIN];

        // The same doubles, not merely close ones.
        assert.equal(pool.hashrate, (1 * expected.shares) / WINDOW);
        assert.deepEqual(
            Object.keys(pool.workers).sort(),
            Object.keys(expected.workers).sort()
        );
        for (const [name, w] of Object.entries<any>(expected.workers)) {
            assert.equal(pool.workers[name].shares, w.shares, name);
            assert.equal(
                pool.workers[name].invalidshares,
                w.invalidshares,
                name
            );
            assert.equal(pool.workers[name].diff, w.diff, name);
        }
        assert.deepEqual(
            Object.keys(pool.miners).sort(),
            Object.keys(expected.miners).sort()
        );
        for (const [name, m] of Object.entries<any>(expected.miners)) {
            assert.equal(pool.miners[name].shares, m.shares, name);
            assert.equal(
                pool.miners[name].invalidshares,
                m.invalidshares,
                name
            );
        }
        assert.equal(pool.workers['Frank.rig1'].shares, 0);
        assert.equal(pool.workers['Frank.rig1'].invalidshares, 44000000000.5);
        assert.ok(pool.miners.Dave, 'a miner is the name before the first dot');
        assert.ok(pool.miners.Carol, 'a name without a dot is its own miner');

        // Pending: the newest RECENT_PENDING, with their confirmations only.
        assert.equal(pool.blocks.pending, 230, 'the count comes from the set');
        assert.equal(pool.pending.blocks.length, RECENT_PENDING);
        assert.equal(pool.pending.blocks[0], blocks(230));
        assert.equal(
            pool.pending.blocks[RECENT_PENDING - 1],
            blocks(230 - RECENT_PENDING + 1)
        );
        assert.equal(Object.keys(pool.pending.confirms).length, RECENT_PENDING);
        assert.equal(pool.pending.confirms.hash230, String(230 % 7));
        assert.equal(pool.pending.confirms.hash1, undefined);
        assert.equal(pool.pending.confirms.hashGone, undefined);

        // The replies after the two scripts.
        assert.equal(pool.workers['0xAlice.rig1'].currRoundShares, 16);
        assert.equal(pool.maxRoundTime, 300);
        assert.deepEqual(pool.payments, [{ time: 1, paid: 5 }]);
        assert.equal(pool.pps.float, 1.5);
        assert.equal(pool.pps.paused, 1);
        assert.equal(pool.walletBalance, 42.5);
        assert.equal(pool.smpps.budget, 3);
        assert.equal(pool.smpps.paidTotal, 4);
        assert.equal(pool.smpps.paused, 1);
    } finally {
        await sumStats.shutdown();
        await clearSumCoin();
    }
});

test('the scripts skip entries they cannot read', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);
    const key = 'oddentriestest:hashrate';
    await redis.del(key);
    await redis.zAdd(key, [
        { score: 1, value: 'garbage' },
        { score: 2, value: 'abc:bad.rig:1' },
        { score: 3, value: 'nan:bad.rig:2' },
        { score: 4, value: '5:solo:3' },
        { score: 5, value: '2:solo' },
        { score: 6, value: '0:zero.rig:4' },
        { score: 7, value: '2345678901.25:big:5' },
        { score: 8, value: '-0.0123:late:6' }
    ]);
    const sums = readShareWindow(
        await redis.eval(SHARE_WINDOW_SCRIPT, {
            keys: [key],
            arguments: ['0']
        })
    );
    await redis.del(key);
    assert.equal(sums.shares, 2345678908.25);
    assert.deepEqual(sums.workers, [
        { name: 'solo', shares: 7, invalidshares: 0, diff: 2 },
        { name: 'zero.rig', shares: 0, invalidshares: 0, diff: 0 },
        {
            name: 'big',
            shares: 2345678901.25,
            invalidshares: 0,
            diff: 2345680000
        },
        { name: 'late', shares: 0, invalidshares: 0.0123, diff: 0.0123 }
    ]);
    assert.deepEqual(sums.miners, [
        { name: 'solo', shares: 7, invalidshares: 0 },
        { name: 'zero', shares: 0, invalidshares: 0 },
        { name: 'big', shares: 2345678901.25, invalidshares: 0 },
        { name: 'late', shares: 0, invalidshares: 0.0123 }
    ]);

    const pendingKey = 'oddentriestest:blocksPending';
    const confirmsKey = 'oddentriestest:blocksPendingConfirms';
    await redis.del([pendingKey, confirmsKey]);
    await redis.sAdd(pendingKey, ['a:t:5:w', 'b:t:9:w', 'nocolon', 'c:t:x:w']);
    await redis.hSet(confirmsKey, { b: '4' });
    const pending = readPendingBlocks(
        await redis.eval(PENDING_BLOCKS_SCRIPT, {
            keys: [pendingKey, confirmsKey],
            arguments: ['1']
        })
    );
    const empty = readPendingBlocks(
        await redis.eval(PENDING_BLOCKS_SCRIPT, {
            keys: ['oddentriestest:none', confirmsKey],
            arguments: ['1']
        })
    );
    await redis.del([pendingKey, confirmsKey]);
    assert.deepEqual(pending, { blocks: ['b:t:9:w'], confirms: { b: '4' } });
    assert.deepEqual(empty, { blocks: [], confirms: {} });
});
