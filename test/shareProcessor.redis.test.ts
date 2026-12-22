import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createClient } from 'redis';

import { createExtraNonces } from '../src/extraNonces.ts';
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
        socket: { host: HOST, port: PORT, reconnectStrategy: false }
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
 * An Ethash solution is good at every server of a pool (the same header), so
 * it is counted by what it is, not by where it came in. A server's node may
 * refuse the block that another's accepts: the share and the block are counted
 * once each, whatever comes first.
 */

const RIG = 'MinerAddress.rig1';
const solved = (work: string, nonce: string, overrides: any = {}) =>
    shareOf({
        solution: { work, nonce },
        blockHash: work,
        txHash: nonce,
        ...overrides
    });
/** handleShare's writes are in once its connection has answered this. */
const written = (processor: any) => processor.connection.ping();
/** What the rig has in the closed round of height 4321 and in the open one. */
const credited = async () => [
    await redis.hGet(`${COIN}:shares:round4321`, RIG),
    await redis.hGet(`${COIN}:shares:roundCurrent`, RIG)
];

test('one solution is counted once, whichever server of the pool takes it', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const servers = [makeProcessor('pplns'), makeProcessor('pplns')];
    for (const nonce of ['n1', 'n2'])
        for (const server of [...servers, ...servers])
            server.handleShare(
                true,
                false,
                solved('h1', nonce, { blockHash: undefined })
            );
    for (const server of servers) await written(server);

    assert.deepEqual(await credited(), [null, '32'], 'two of difficulty 16');
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validShares'), '2');
    assert.equal(await redis.lLen(`${COIN}:shares:pplnsWindow`), 2);
});

for (const [name, answers] of Object.entries({
    'accepted, then refused': [true, false],
    'refused, then accepted': [false, true],
    'accepted twice': [true, true],
    'refused twice, then accepted, then refused': [false, false, true, false]
}))
    test(`a solution whose block is ${name} is one share and one block`, async (t) => {
        if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

        for (const accepted of answers) {
            const server = makeProcessor('pplns');
            server.handleShare(true, accepted, solved('h1', 'n1'));
            await written(server);
        }

        assert.deepEqual(await credited(), ['16', null], 'the new round');
        assert.deepEqual(
            await redis.lRange(`${COIN}:shares:pplnsWindow`, 0, -1),
            [`${RIG}:16`]
        );
        assert.deepEqual(
            await redis.lRange(`${COIN}:shares:pplnsRound4321`, 0, -1),
            [`${RIG}:16`]
        );
        assert.equal(await redis.sCard(`${COIN}:blocksPending`), 1);
        const stats = await redis.hGetAll(`${COIN}:stats`);
        assert.equal(stats.validShares, '1');
        assert.equal(stats.validBlocks, '1');
        assert.equal(await redis.zCard(`${COIN}:hashrate`), 1);
        await until(() => journalFiles().length === 0);
    });

test('a solution that belongs to a connection counts through that one only', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const [here, there] = [makeProcessor(), makeProcessor()];
    const { extraNonce, owner } = await createExtraNonces(
        here.connection,
        COIN
    )('a/1');
    const share = async (nonce: string, by: any = {}, block = false) => {
        there.handleShare(
            true,
            block,
            solved('h1', nonce, {
                solution: { work: 'h1', nonce, extraNonce, ...by },
                ...(!block && { blockHash: undefined })
            })
        );
        await written(there);
        return credited();
    };
    // By eth-proxy, and by a connection that had it before a failover of Redis.
    for (const by of [{ owner: '' }, { owner: 'another' }, {}])
        assert.deepEqual(await share('n1', by), [null, null]);
    assert.equal(await redis.exists(`${COIN}:hashrate`), 0);
    // It is not used up by that.
    assert.deepEqual(await share('n1', { owner }), [null, '16']);
    assert.deepEqual(await share('n1', { owner }), [null, '16']);
    // No connection has this one.
    for (const by of [{ owner: '' }, { owner }])
        await share(`n2 ${by.owner}`, { extraNonce: 'ffffff', ...by });
    assert.deepEqual(await credited(), [null, '48']);

    // A block is a block.
    assert.deepEqual(await share('n3', { owner: '' }, true), ['48', null]);
    assert.equal(await redis.sCard(`${COIN}:blocksPending`), 1);
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '1');
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validShares'), '3');
});

test('no two connections of a pool have the same extranonce', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const pools = [makeProcessor(), makeProcessor()].map(({ connection }) =>
        createExtraNonces(connection, COIN)
    );
    const take = (agent: string, count: number) =>
        Promise.all(
            Array.from({ length: count }, (_, i) => pools[i % 2](agent))
        );
    // NiceHash has 4096 of its own: 300 at random would hardly all differ.
    const short = await take('NiceHash/1.0.0', 300);
    const long = await take('ethminer/0.19.0', 300);
    const all = [...short, ...long].map(({ extraNonce }) => extraNonce);
    assert.ok(all.slice(0, 300).every((e) => /^f[0-9a-f]{3}$/.test(e)));
    assert.ok(all.slice(300).every((e) => /^[0-9a-e][0-9a-f]{5}$/.test(e)));
    assert.equal(new Set(all).size, 600);

    // They outlast the connection, and one that Redis has lost comes back,
    // if no one else has it by then.
    const [{ extraNonce, keep }] = long;
    const key = `${COIN}:extraNonce:${extraNonce}`;
    const isHeld = async () => {
        const seconds = await redis.ttl(key);
        assert.ok(seconds > 590 && seconds <= 600, `${seconds} s`);
    };
    await isHeld();
    await redis.expire(key, 100);
    assert.equal(await keep(), true);
    await isHeld();
    await redis.del(key);
    assert.equal(await keep(), true);
    await isHeld();
    await redis.set(key, 'another', { EX: 100 });
    assert.equal(await keep(), false);
    assert.equal(await redis.get(key), 'another');
    assert.ok((await redis.ttl(key)) <= 100);

    for (let e = 0xf000; e <= 0xffff; e++)
        await redis.set(`${COIN}:extraNonce:${e.toString(16)}`, '1');
    await assert.rejects(
        take('NiceHash/1.0.0', 1),
        /all extranonces are in use/
    );
    await take('ethminer/0.19.0', 1);
});

test('two solutions of one work are two shares and one block', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    for (const nonce of ['n1', 'n2']) {
        const server = makeProcessor();
        server.handleShare(true, true, solved('h1', nonce));
        await written(server);
    }
    assert.deepEqual(await credited(), ['16', '16']);
    const [pending, ...more] = await redis.sMembers(`${COIN}:blocksPending`);
    assert.equal(more.length, 0);
    assert.deepEqual(pending.split(':').slice(0, 2), ['h1', 'n1']);
});

test('the solutions of a work are kept until an hour after the last one', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const server = makeProcessor();
    const key = `${COIN}:solutions:h1`;
    const share = async (nonce: string) => {
        server.handleShare(
            true,
            false,
            solved('h1', nonce, { blockHash: undefined })
        );
        await written(server);
        return redis.ttl(key);
    };
    const first = await share('n1');
    assert.ok(first > 3500 && first <= 3600, `${first} s`);
    await redis.expire(key, 100);
    assert.ok((await share('n2')) > 3500);
    assert.deepEqual(await credited(), [null, '32']);

    // Nothing moved for longer than that and no one mined: who comes back to
    // the same work is credited, be it with a solution from before.
    await redis.del(key);
    await share('n1');
    assert.deepEqual(await credited(), [null, '48']);
});

test('a worker name that is not whole text loses neither the share nor the block', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    // Half a surrogate pair: JSON carries it, the script's decoder does not.
    const worker = 'rig\ud800"\\\u0000';
    const server = makeProcessor();
    server.handleShare(
        true,
        false,
        solved('h1', 'n1', { worker, blockHash: undefined })
    );
    server.handleShare(true, true, solved('h1', 'n2', { worker }));
    server.handleShare(true, true, shareOf({ worker, blockHash: 'bh' }));
    await written(server);
    const name = 'rig\ufffd"\\\u0000';
    assert.deepEqual(await redis.hKeys(`${COIN}:shares:round4321`), [name]);
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validShares'), '3');
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '2');
    await until(() => journalFiles().length === 0);
});

test('two blocks of one height: the round stays as the first one closed it', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const [first, second] = [makeProcessor(), makeProcessor()];
    const other = 'OtherAddress.rig1';
    const round = `${COIN}:shares:round`;
    const times = `${COIN}:shares:times`;
    first.handleShare(true, false, shareOf({ worker: other, difficulty: 48 }));
    await written(first);
    await redis.hSet(`${times}Current`, other, '60');
    first.handleShare(true, true, solved('h1', 'n1'));
    await written(first);
    await redis.hSet(`${times}Current`, RIG, '1');
    second.handleShare(true, true, solved('h2', 'n1'));
    await written(second);
    // One of the two pays, by this round.
    assert.deepEqual(await redis.hGetAll(`${round}4321`), {
        [other]: '48',
        [RIG]: '16'
    });
    assert.deepEqual(await redis.hGetAll(`${times}4321`), { [other]: '60' });
    assert.equal(await redis.sCard(`${COIN}:blocksPending`), 2);

    // The share of the other one counts for the next height.
    assert.deepEqual(await redis.hGetAll(`${round}Current`), { [RIG]: '16' });
    second.handleShare(true, true, solved('h3', 'n1', { height: 4322 }));
    await written(second);
    assert.deepEqual(await redis.hGetAll(`${round}4322`), { [RIG]: '32' });
    assert.deepEqual(await redis.hGetAll(`${times}4322`), { [RIG]: '1' });
    assert.equal(await redis.exists(`${round}Current`), 0);
});

test('a file of the version before this one is recorded, whatever its worker is called', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    fs.mkdirSync(journalDir, { recursive: true });
    const file = path.join(journalDir, `${COIN}-4321-bh.json`);
    const round = `${COIN}:shares:round`;
    fs.writeFileSync(
        file,
        JSON.stringify({
            coin: COIN,
            height: 4321,
            blockHash: 'bh',
            commands: [
                ['hincrbyfloat', `${round}Current`, 'rig\ud800', '16'],
                ['rename', `${round}Current`, `${round}4321`],
                ['sadd', `${COIN}:blocksPending`, 'bh:tx:4321:rig\ud800:1']
            ]
        })
    );
    const minutesAgo = (Date.now() - 2 * 60 * 1000) / 1000;
    fs.utimesSync(file, minutesAgo, minutesAgo);
    makeProcessor(undefined, {}, { checkIntervalMs: 50 });
    await until(() => journalFiles().length === 0);
    assert.deepEqual(await redis.hGetAll(`${round}4321`), {
        'rig\ufffd': '16'
    });
    assert.equal(await redis.sCard(`${COIN}:blocksPending`), 1);
});

test('a found block that waited in a file does not count its share again', async (t) => {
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
    first.handleShare(true, true, solved('h1', 'n1'));
    first.handleShare(true, true, solved('h1', 'n2'));
    first.connection.destroy();
    const files = journalFiles();
    assert.equal(files.length, 2, 'a file for each solution');

    // Another server's node had refused one of them.
    const second = makeProcessor(undefined, {}, { checkIntervalMs: 50 });
    second.handleShare(true, false, solved('h1', 'n1'));
    await written(second);
    const minutesAgo = (Date.now() - 2 * 60 * 1000) / 1000;
    for (const name of files)
        fs.utimesSync(path.join(journalDir, name), minutesAgo, minutesAgo);
    await until(() => journalFiles().length === 0);
    assert.equal(await redis.sCard(`${COIN}:blocksPending`), 1);
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validBlocks'), '1');
    assert.equal(await redis.hGet(`${COIN}:stats`, 'validShares'), '2');
    const [closed, open] = (await credited()).map(Number);
    assert.equal(closed + open, 32);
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

    const waits = t.mock.method(fs, 'fsyncSync');
    const flushes = t.mock.method(fs, 'fsync', (_fd: number, done: any) =>
        done(new Error('EIO'))
    );
    const warnings = t.mock.method(silentLogger, 'warning');
    processor.handleShare(
        true,
        true,
        shareOf({ blockHash: 'bh'.repeat(16), txHash: 'tx'.repeat(16) })
    );
    assert.equal(journalFiles().length, 1, 'the block is in a file at once');
    assert.equal(waits.mock.callCount(), 0, 'no miner waits for the disk');
    await until(() => flushes.mock.callCount() === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const warned = warnings.mock.calls.filter((call: any) =>
        call.arguments.at(-1).includes('power cut: EIO')
    );
    assert.equal(warned.length, 1);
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

test('a block whose file does not reach the disk is worth a word, unless the file is gone', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const processor = makeProcessor();
    await until(() => processor.isRecording());
    const warnings = t.mock.method(silentLogger, 'warning');
    let code = '';
    const opens = t.mock.method(
        fs,
        'open',
        (_file: string, _flags: string, done: any) =>
            done(Object.assign(new Error(code), { code }))
    );
    const said = () =>
        warnings.mock.calls.filter((call: any) =>
            call.arguments.at(-1).includes('power cut')
        ).length;

    code = 'EMFILE';
    processor.handleShare(true, true, shareOf({ blockHash: 'b1'.repeat(16) }));
    assert.deepEqual([opens.mock.callCount(), said()], [1, 1]);
    code = 'ENOENT';
    processor.handleShare(true, true, shareOf({ blockHash: 'b2'.repeat(16) }));
    assert.deepEqual([opens.mock.callCount(), said()], [2, 1]);
    await until(() => journalFiles().length === 0);
});

test('a block file that a power cut left half written is told once, and stays', async (t) => {
    if (!available) return t.skip(`no Redis on ${HOST}:${PORT}`);

    const errors = t.mock.method(silentLogger, 'error');
    const minutesAgo = (Date.now() - 2 * 60 * 1000) / 1000;
    // The processors of the other tests are still there, and look into theirs.
    const own = fs.mkdtempSync(path.join(journalDir, 'own-'));
    const leave = (name: string, content: string) => {
        const file = path.join(own, name);
        fs.writeFileSync(file, content);
        fs.utimesSync(file, minutesAgo, minutesAgo);
        return file;
    };
    const halves = [
        leave(`${COIN}-1-a.json`, ''),
        leave(`${COIN}-2-b.json`, `{"coin":"${COIN}","hei`)
    ];
    const whole = leave(
        `${COIN}-3-c.json`,
        JSON.stringify({
            coin: COIN,
            height: 3,
            blockHash: 'c3'.repeat(16),
            commands: [['sadd', `${COIN}:blocksPending`, 'c3']]
        })
    );
    makeProcessor(undefined, {}, { checkIntervalMs: 20, journalDir: own });
    await until(() => !fs.existsSync(whole));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(await redis.sMembers(`${COIN}:blocksPending`), ['c3']);
    for (const file of halves) {
        assert.ok(fs.existsSync(file));
        assert.equal(
            errors.mock.calls.filter((call: any) =>
                call.arguments.at(-1).startsWith(`${file} is cut short`)
            ).length,
            1
        );
    }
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
