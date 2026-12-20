import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from 'redis';

import {
    execCommands,
    fillRecentConfirmed,
    recentConfirmedCommands,
    recentConfirmedKey,
    RECENT_CONFIRMED
} from '../src/redisUtil.ts';

/*
 * The capped, height-scored index of confirmed blocks that stats reads in
 * place of the whole <coin>:blocksConfirmed set, which only ever grows.
 *
 * Real Redis on REDIS_TEST_PORT (default 6399), skipped when absent; CI runs
 * one.
 */

const PORT = Number(process.env.REDIS_TEST_PORT || 6399);
const HOST = process.env.REDIS_TEST_HOST || '127.0.0.1';
const COIN = 'recentindextest';
const KEY = recentConfirmedKey(COIN);

const block = (height: number) =>
    `hash${height}:tx${height}:${height}:Alice.rig1:${height}`;
const heights = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => block(from + i));

let redis: any;
let available = false;

async function clearCoinKeys() {
    const keys = await redis.keys(`${COIN}:*`);
    if (keys.length) await redis.del(keys);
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
});

beforeEach(async () => {
    if (available) await clearCoinKeys();
});

after(async () => {
    if (available) {
        await clearCoinKeys();
        await redis.quit();
    }
});

const newestFirst = () => redis.zRange(KEY, 0, -1, { REV: true });

test('filing confirmed blocks keeps the newest ones by height', async (t) => {
    if (!available) return t.skip('no redis');
    // Out of order and over two payment rounds.
    await execCommands(
        redis,
        recentConfirmedCommands(COIN, [block(30), block(10), block(20)])
    );
    await execCommands(redis, recentConfirmedCommands(COIN, heights(100, 60)));

    const index = await newestFirst();
    assert.equal(index.length, RECENT_CONFIRMED);
    assert.equal(index[0], block(159));
    assert.equal(index[RECENT_CONFIRMED - 1], block(110));
});

test('no confirmed blocks, no commands', () => {
    assert.deepEqual(recentConfirmedCommands(COIN, []), []);
});

test('a missing index is built from the full set', async (t) => {
    if (!available) return t.skip('no redis');
    await redis.sAdd(`${COIN}:blocksConfirmed`, heights(1, 120));

    await fillRecentConfirmed(redis, COIN);

    const index = await newestFirst();
    assert.equal(index.length, RECENT_CONFIRMED);
    assert.equal(index[0], block(120));
    assert.equal(index[RECENT_CONFIRMED - 1], block(71));
});

test('a block the payment processor filed first stays in the fill', async (t) => {
    if (!available) return t.skip('no redis');
    await redis.sAdd(`${COIN}:blocksConfirmed`, heights(1, 60));
    await execCommands(redis, recentConfirmedCommands(COIN, [block(61)]));

    await fillRecentConfirmed(redis, COIN);

    const index = await newestFirst();
    assert.equal(index.length, RECENT_CONFIRMED);
    assert.equal(index[0], block(61));
    assert.equal(index[RECENT_CONFIRMED - 1], block(12));
});

test('a refill catches up with blocks nobody filed', async (t) => {
    if (!available) return t.skip('no redis');
    await redis.sAdd(`${COIN}:blocksConfirmed`, heights(1, 60));
    await fillRecentConfirmed(redis, COIN);
    // A paying host on an older version moves blocks into the set only.
    await redis.sAdd(`${COIN}:blocksConfirmed`, block(1000));

    await fillRecentConfirmed(redis, COIN);

    const index = await newestFirst();
    assert.equal(index.length, RECENT_CONFIRMED);
    assert.equal(index[0], block(1000));
    assert.equal(index[RECENT_CONFIRMED - 1], block(12));
});

test('a small pool indexes every confirmed block', async (t) => {
    if (!available) return t.skip('no redis');
    await redis.sAdd(`${COIN}:blocksConfirmed`, heights(1, 3));

    await fillRecentConfirmed(redis, COIN);

    assert.deepEqual(await newestFirst(), [block(3), block(2), block(1)]);
});

test('no confirmed blocks, no index', async (t) => {
    if (!available) return t.skip('no redis');

    await fillRecentConfirmed(redis, COIN);

    assert.equal(await redis.exists(KEY), 0);
});
