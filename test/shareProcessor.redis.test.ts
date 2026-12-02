import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createClient } from 'redis';

import ShareProcessor from '../src/shareProcessor.ts';

/*
 * Integration tests for shareProcessor against a real Redis.
 *
 * Everything a miner earns starts here: handleShare turns each accepted
 * submission into the Redis writes the payment processor later reads. Only
 * pure logic was covered before, so a wrong key name or a lost round could not
 * be caught by the suite.
 *
 * Needs a Redis on REDIS_TEST_PORT (default 6399); the tests skip when none is
 * reachable, so `npm test` still works on a machine without one. CI runs a
 * redis service, so the coverage is real there.
 */

const PORT = Number(process.env.REDIS_TEST_PORT || 6399);
const HOST = process.env.REDIS_TEST_HOST || '127.0.0.1';
const COIN = 'testcoin';

let redis: any;
let available = false;

/** Test files share one Redis and run in parallel; only clear our own keys. */
async function clearCoinKeys() {
    const keys = await redis.keys(`${COIN}:*`);
    if (keys.length) await redis.del(keys);
}

const silentLogger: any = {
    debug: () => {},
    warning: () => {},
    error: () => {},
    special: () => {}
};

// Each processor opens its own Redis connection; they are closed in after()
// so the test process can exit on its own.
const processors: any[] = [];

// Found blocks are journaled here instead of ./unrecorded-blocks.
const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'namp-journal-'));
const journalFiles = () =>
    fs.readdirSync(journalDir).filter((name) => name.endsWith('.json'));

function makeProcessor(
    paymentMode?: string,
    extra: any = {},
    // port: reach Redis through a relay; the rest are ShareProcessorInternals
    { port = PORT, ...internals }: any = {}
) {
    const processor: any = new (ShareProcessor as any)(
        silentLogger,
        {
            coin: { name: COIN, symbol: 'TST' },
            redis: { host: HOST, port },
            paymentProcessing: paymentMode
                ? { paymentMode, ...extra }
                : undefined
        },
        { journalDir, ...internals }
    );
    processors.push(processor);
    return processor;
}

async function until(
    condition: () => boolean | Promise<boolean>,
    timeoutMs = 5000
) {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

/**
 * A TCP relay to the test Redis: cut() makes Redis unreachable (connections
 * dropped, the port refusing), open() brings it back on the same port.
 */
const relays: any[] = [];
async function relay() {
    const sockets = new Set<net.Socket>();
    let server: net.Server;
    let port = 0;
    const open = () =>
        new Promise<void>((resolve) => {
            server = net.createServer((client) => {
                const upstream = net.connect(PORT, HOST);
                client.pipe(upstream).pipe(client);
                for (const socket of [client, upstream]) {
                    sockets.add(socket);
                    socket.on('error', () => {});
                    socket.on('close', () => {
                        sockets.delete(socket);
                        client.destroy();
                        upstream.destroy();
                    });
                }
            });
            server.listen(port, HOST, () => {
                port = (server.address() as net.AddressInfo).port;
                resolve();
            });
        });
    const cut = () =>
        new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
        });
    await open();
    const link = { port, open, cut };
    relays.push(link);
    return link;
}

/** handleShare fires its Redis writes without awaiting; give them a turn. */
async function settled() {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (await redis.exists(`${COIN}:hashrate`)) return;
    }
}

before(async () => {
    redis = createClient({
        socket: { host: HOST, port: PORT, connectTimeout: 500 }
    });
    redis.on('error', () => {});
    try {
        await redis.connect();
        available = true;
    } catch {
        available = false;
    }
});

after(async () => {
    // destroy(), not quit(): a QUIT to a cut relay would wait forever.
    for (const processor of processors) processor.connection.destroy();
    for (const link of relays) await link.cut();
    fs.rmSync(journalDir, { recursive: true, force: true });
    if (available) {
        await clearCoinKeys();
        await redis.quit();
    }
});

beforeEach(async () => {
    if (available) await clearCoinKeys();
    for (const name of journalFiles()) fs.rmSync(path.join(journalDir, name));
});

const shareOf = (overrides: any = {}) => ({
    worker: 'MinerAddress.rig1',
    difficulty: 16,
    height: 4321,
    blockHash: undefined,
    txHash: undefined,
    ...overrides
});

test('a valid share is credited to the current round and the hashrate log', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    makeProcessor().handleShare(true, false, shareOf());
    await settled();

    assert.equal(
        await redis.hGet(`${COIN}:shares:roundCurrent`, 'MinerAddress.rig1'),
        '16',
        'round shares must accumulate per worker'
    );
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validShares'), '1');
    assert.equal(await redis.hGet(`${COIN}:stats`, 'invalidShares'), null);

    // The hashrate entry is scored by timestamp and carries diff:worker:ms.
    const entries = await redis.zRange(`${COIN}:hashrate`, 0, -1);
    assert.equal(entries.length, 1);
    const [diff, worker] = entries[0].split(':');
    assert.equal(diff, '16');
    assert.equal(worker, 'MinerAddress.rig1', 'the full worker name is logged');
});

test('an invalid share only counts against the stats, with a negative hashrate entry', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    makeProcessor().handleShare(false, false, shareOf());
    await settled();

    assert.equal(await redis.hGet(`${COIN}:stats`, 'invalidShares'), '1');
    assert.equal(
        await redis.exists(`${COIN}:shares:roundCurrent`),
        0,
        'no round credit'
    );

    // Negative difficulty is how stats tells invalid work apart when it
    // rebuilds hashrates from the same sorted set.
    const [entry] = await redis.zRange(`${COIN}:hashrate`, 0, -1);
    assert.equal(entry.split(':')[0], '-16');
});

test('finding a block closes the round and records it as pending', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const processor = makeProcessor();
    processor.handleShare(true, false, shareOf({ difficulty: 8 }));
    await settled();

    processor.handleShare(
        true,
        true,
        shareOf({
            difficulty: 8,
            blockHash: 'bh'.repeat(16),
            txHash: 'tx'.repeat(16)
        })
    );
    for (
        let i = 0;
        i < 20 && !(await redis.exists(`${COIN}:shares:round4321`));
        i++
    ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // The round is renamed to the block height, so the next round starts clean
    // and the payment processor can pay exactly the shares that found it.
    assert.equal(await redis.exists(`${COIN}:shares:roundCurrent`), 0);
    assert.equal(
        await redis.hGet(`${COIN}:shares:round4321`, 'MinerAddress.rig1'),
        '16',
        'the closed round holds both shares'
    );

    const [pending] = await redis.sMembers(`${COIN}:blocksPending`);
    const [blockHash, txHash, height, worker] = pending.split(':');
    assert.equal(blockHash, 'bh'.repeat(16));
    assert.equal(txHash, 'tx'.repeat(16));
    assert.equal(height, '4321');
    assert.equal(worker, 'MinerAddress.rig1');
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '1');
});

test('a rejected block is counted without closing the round', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    makeProcessor().handleShare(
        true,
        false,
        shareOf({ blockHash: 'ab'.repeat(32) })
    );
    await settled();

    assert.equal(await redis.hGet(`${COIN}:stats`, 'invalidBlocks'), '1');
    assert.equal(await redis.exists(`${COIN}:blocksPending`), 0);
    assert.equal(
        await redis.exists(`${COIN}:shares:roundCurrent`),
        1,
        'the round must survive a rejected block'
    );
});

test('PPLNS keeps a capped, newest-first window and snapshots it per block', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    // The rolling log is capped by paymentProcessing.pplns.maxLogLength.
    const processor = makeProcessor('pplns', { pplns: { maxLogLength: 3 } });
    processor.handleShare(true, false, shareOf({ worker: 'A', difficulty: 1 }));
    await settled();
    processor.handleShare(true, false, shareOf({ worker: 'B', difficulty: 2 }));
    processor.handleShare(true, false, shareOf({ worker: 'C', difficulty: 3 }));
    for (
        let i = 0;
        i < 20 && (await redis.lLen(`${COIN}:shares:pplnsWindow`)) < 3;
        i++
    ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Newest at the head — pplnsLogic walks the window newest-first.
    assert.deepEqual(await redis.lRange(`${COIN}:shares:pplnsWindow`, 0, -1), [
        'C:3',
        'B:2',
        'A:1'
    ]);

    processor.handleShare(
        true,
        true,
        shareOf({ worker: 'D', difficulty: 4, blockHash: 'x' })
    );
    for (
        let i = 0;
        i < 20 && !(await redis.exists(`${COIN}:shares:pplnsRound4321`));
        i++
    ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // The window is capped at pplns entries...
    assert.equal(await redis.lLen(`${COIN}:shares:pplnsWindow`), 3);
    assert.deepEqual(await redis.lRange(`${COIN}:shares:pplnsWindow`, 0, -1), [
        'D:4',
        'C:3',
        'B:2'
    ]);
    // ...and the block snapshot copies it, including the winning share.
    assert.deepEqual(
        await redis.lRange(`${COIN}:shares:pplnsRound4321`, 0, -1),
        ['D:4', 'C:3', 'B:2']
    );
});

test('PPS buffers each share for the per-share payout', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const processor = makeProcessor('pps');
    processor.handleShare(true, false, shareOf({ difficulty: 5 }));
    await settled();
    processor.handleShare(true, false, shareOf({ difficulty: 7 }));
    for (let i = 0; i < 20; i++) {
        if (
            (await redis.hGet(
                `${COIN}:pps:shareBuffer`,
                'MinerAddress.rig1'
            )) === '12'
        )
            break;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(
        await redis.hGet(`${COIN}:pps:shareBuffer`, 'MinerAddress.rig1'),
        '12'
    );
    // PROP bookkeeping continues regardless of the payment mode.
    assert.equal(
        await redis.hGet(`${COIN}:shares:roundCurrent`, 'MinerAddress.rig1'),
        '12'
    );
});

/*
 * Taking shares only while they can be recorded (2026-12-02: two pools whose
 * Redis address had stopped answering kept mining for four hours, and the
 * restart that fixed the address dropped every block they had found).
 */

test('miners wait for the first write; a short outage passes, a long one turns them away until Redis is back', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const link = await relay();
    const processor = makeProcessor(
        undefined,
        {},
        { port: link.port, graceMs: 600, checkIntervalMs: 50 }
    );
    const changes: boolean[] = [];
    processor.onRecordingChange((recording: boolean) =>
        changes.push(recording)
    );
    assert.equal(
        processor.isRecording(),
        false,
        'not before Redis has taken a write'
    );
    await until(() => processor.isRecording());

    await link.cut();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
        processor.isRecording(),
        true,
        'an outage shorter than the grace period drops no one'
    );
    await until(() => !processor.isRecording());

    await link.open();
    await until(() => processor.isRecording());
    assert.deepEqual(changes, [true, false, true]);
});

test('a block found while Redis is away waits in a file and is recorded when Redis is back', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const link = await relay();
    const processor = makeProcessor(
        undefined,
        {},
        { port: link.port, checkIntervalMs: 50 }
    );
    await until(() => processor.isRecording());
    await link.cut();
    await until(() => !processor.connection.isReady);

    processor.handleShare(
        true,
        true,
        shareOf({ blockHash: 'bh'.repeat(16), txHash: 'tx'.repeat(16) })
    );
    assert.equal(journalFiles().length, 1, 'the block is on disk at once');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await redis.exists(`${COIN}:blocksPending`), 0);

    await link.open();
    await until(async () => (await redis.sCard(`${COIN}:blocksPending`)) === 1);
    await until(() => journalFiles().length === 0);
    assert.equal(
        await redis.hGet(`${COIN}:shares:round4321`, 'MinerAddress.rig1'),
        '16'
    );
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '1');
});

test('a block left in a file by a pool process that stopped is recorded by the next one, once', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const link = await relay();
    const first = makeProcessor(
        undefined,
        {},
        { port: link.port, checkIntervalMs: 50 }
    );
    await until(() => first.isRecording());
    await link.cut();
    await until(() => !first.connection.isReady);
    first.handleShare(
        true,
        true,
        shareOf({ blockHash: 'bh'.repeat(16), txHash: 'tx'.repeat(16) })
    );
    // The process stops: what node-redis held in memory is gone, the file is not.
    first.connection.destroy();
    const [name] = journalFiles();
    const file = path.join(journalDir, name);
    const content = fs.readFileSync(file, 'utf8');
    // Files are retried once they are a minute old.
    const minutesAgo = (Date.now() - 2 * 60 * 1000) / 1000;
    fs.utimesSync(file, minutesAgo, minutesAgo);

    makeProcessor(undefined, {}, { checkIntervalMs: 50 });
    await until(async () => (await redis.sCard(`${COIN}:blocksPending`)) === 1);
    await until(() => journalFiles().length === 0);
    const [pending] = await redis.sMembers(`${COIN}:blocksPending`);
    assert.equal(pending.split(':')[0], 'bh'.repeat(16));
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '1');

    // The same file again (another process retrying it, or a retry whose reply
    // was lost) changes nothing.
    fs.writeFileSync(file, content);
    fs.utimesSync(file, minutesAgo, minutesAgo);
    await until(() => journalFiles().length === 0);
    assert.equal(await redis.sCard(`${COIN}:blocksPending`), 1);
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '1');
    assert.equal(
        await redis.hGet(`${COIN}:shares:round4321`, 'MinerAddress.rig1'),
        '16'
    );
});
