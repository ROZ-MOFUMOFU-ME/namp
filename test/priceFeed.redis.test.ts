import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from 'redis';

import PriceFeed from '../src/priceFeed.ts';

/*
 * What the price feed leaves in Redis: a coin that the config no longer lists
 * goes; one that is listed but got no price this time keeps its last one.
 *
 * Real Redis on REDIS_TEST_PORT (default 6399), skipped when absent; CI runs
 * one.
 */

const PORT = Number(process.env.REDIS_TEST_PORT || 6399);
const HOST = process.env.REDIS_TEST_HOST || '127.0.0.1';
const KEYS = ['priceFeed:prices', 'priceFeed:lastUpdated'];

let redis: any;
let available = false;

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
    await redis.del(KEYS);
});

after(async () => {
    if (available) {
        await redis.del(KEYS);
        await redis.quit();
    }
});

test('a coin taken out of the config takes its price along', async (t) => {
    if (!available) return t.skip('no redis');
    await redis.hSet('priceFeed:prices', {
        OLD: '{"price":1}',
        QUIET: '{"price":2}',
        MONA: '{"price":3}'
    });
    process.env.pools = '{}';
    process.env.portalConfig = JSON.stringify({
        redis: { host: HOST, port: PORT },
        priceFeed: {
            providers: ['coingecko'],
            vsCurrency: 'jpy',
            coins: { mona: 'monacoin', QUIET: 'quietcoin' }
        }
    });
    const ask = globalThis.fetch;
    globalThis.fetch = (async () =>
        Response.json({ monacoin: { jpy: 7.5 } })) as typeof fetch;
    const feed: any = {};
    const log: any = new Proxy({}, { get: () => () => {} });
    try {
        (PriceFeed as any).call(feed, log);
        await feed.update();
    } finally {
        globalThis.fetch = ask;
        feed.stop();
    }
    const prices = await redis.hGetAll('priceFeed:prices');
    assert.deepEqual(Object.keys(prices).sort(), ['MONA', 'QUIET']);
    assert.equal(JSON.parse(prices.MONA).price, 7.5);
    assert.equal(JSON.parse(prices.QUIET).price, 2);
    assert.ok(Number(await redis.get('priceFeed:lastUpdated')) > 0);
});
