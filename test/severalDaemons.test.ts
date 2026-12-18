import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';

import daemonModule, { mayBeDone, times } from '../src/daemon.ts';
import { createPool } from '../src/pool.ts';
import { freePort } from './helpers/freePort.ts';
import {
    ADDRESS,
    Chain,
    HOST,
    MAGIC,
    MockDaemon,
    Miner,
    SHARE_DIFF,
    sleep,
    until,
    within
} from './helpers/mockNetwork.ts';

/*
 * A pool with two daemons in "daemons": the real pool, daemon interface, p2p
 * link and stratum server against two daemons of one chain. The first does the
 * work, the second takes over when the first is of no use, and a found block
 * goes to both.
 */

Object.assign(times, {
    look: 60,
    lookAnswer: 150,
    answer: 400,
    block: 400,
    comeBack: 600
});

const open: Array<() => unknown> = [];
afterEach(async () => {
    // Each part on its own, and none for ever: one that fails or hangs leaves
    // the others to do, and the first error is told at the end.
    const failed: unknown[] = [];
    for (const close of open.splice(0))
        await within(
            'a part of the cleanup',
            Promise.resolve().then(close)
        ).catch((error) => failed.push(error));
    if (failed.length) throw failed[0];
});

async function twoDaemons() {
    const chain = new Chain();
    const [A, B] = [new MockDaemon(chain), new MockDaemon(chain)];
    open.push(
        () => A.down(),
        () => B.down()
    );
    await A.up();
    await B.up();
    return { chain, A, B };
}

async function startPool(daemons: MockDaemon[], options: any = {}) {
    const port = await freePort();
    const pool: any = createPool(
        {
            coin: {
                name: 'mockcoin',
                symbol: 'MOCK',
                algorithm: 'sha256',
                peerMagic: MAGIC
            },
            address: ADDRESS,
            rewardRecipients: {},
            blockRefreshInterval: 0, // p2p and the looks have to do
            jobRebroadcastTimeout: 3600,
            connectionTimeout: 600,
            p2p: {
                enabled: true,
                host: HOST,
                port: daemons[0].p2pPort,
                retryMs: 100
            },
            ports: { [port]: { diff: SHARE_DIFF } },
            daemons: daemons.map((daemon) => ({
                host: HOST,
                port: daemon.rpcPort,
                p2pPort: daemon.p2pPort,
                user: 'u',
                password: 'p'
            })),
            ...options
        },
        (_ip: any, _port: any, _worker: any, _password: any, callback: any) =>
            callback({ error: null, authorized: true, disconnect: false })
    );
    const logs: string[] = [];
    const shares: any[] = [];
    let running = false;
    pool.on('log', (severity: string, text: string) =>
        logs.push(`${severity}: ${text}`)
    );
    pool.on('share', (valid: boolean, block: boolean, data: any) =>
        shares.push({ valid, block, hash: data.blockHash, tx: data.txHash })
    );
    pool.on('started', () => (running = true));
    let stopped: Promise<void> | undefined;
    const stop = () =>
        (stopped ??= new Promise<void>((resolve) => pool.stop(resolve)));
    open.unshift(stop);
    pool.start();
    return {
        logs,
        shares,
        pool,
        stop,
        said: (text: string) => logs.filter((line) => line.includes(text)),
        started: (limit = 5000) =>
            until('the pool starts', () => running, limit),
        running: () => running,
        inUse: () => pool.daemon.inUse()?.index,
        job: () => pool.jobManager.currentJob.rpcData,
        /** The miner has the job that the pool has. */
        upToDate: (miner: Miner) =>
            miner.job[0] === pool.jobManager.currentJob.jobId,
        miner() {
            const miner = new Miner(port);
            open.unshift(() => miner.socket.destroy());
            return miner.start();
        }
    };
}

async function running(options?: any) {
    const net = await twoDaemons();
    const p = await startPool([net.A, net.B], options);
    await p.started();
    await until('p2p with the first', () => net.A.peers.size === 1);
    return { ...net, ...p };
}

test('both are there: the first does the work, the second is only looked at', async () => {
    const { chain, B, inUse, job, miner } = await running();
    const m = await miner();
    chain.grow();
    await until('the new job', () => job().height === chain.tip.height + 1);
    await sleep(400);
    assert.equal(inUse(), 0);
    assert.equal(B.peers.size, 0);
    assert.deepEqual([...new Set(B.calls)].sort(), [
        'getblockcount',
        'getblockhash',
        'getblocktemplate',
        'validateaddress'
    ]);
    assert.ok(B.count('getblockcount') >= 4);
    assert.ok(
        B.count('getblocktemplate') <= 3,
        'a template for each new block only'
    );
    for (const method of ['validateaddress', 'getblockhash'])
        assert.equal(B.count(method), 1, `${method}: only at the first look`);
    assert.equal(m.closed, false);
});

const failures: Array<[string, (A: MockDaemon) => unknown, string]> = [
    ['is gone', (A) => A.down(), 'ECONNREFUSED'],
    ['hangs', (A) => (A.mode = 'hang'), 'no answer in'],
    ['loads its index', (A) => (A.mode = 'loading'), 'Loading block index'],
    ['gives no templates', (A) => (A.mode = 'notemplate'), 'not connected!'],
    [
        'gives empty ones',
        (A) => (A.answers.getblocktemplate = () => ({})),
        'it gives no work'
    ],
    ['stands still', (A) => (A.follows = false), 'lacks a block']
];
for (const [name, hurt, why] of failures) {
    test(`the first ${name}: the second takes over, and the miner stays connected`, async () => {
        const { chain, A, B, inUse, job, miner, said, shares, upToDate } =
            await running();
        const m = await miner();
        await hurt(A);
        const growing = setInterval(() => chain.grow(), 90);
        open.unshift(() => clearInterval(growing));
        await until('the second takes over', () => inUse() === 1);
        await until('p2p with the second', () => B.peers.size === 1);
        const before = m.job[0];
        await until('a job from the second', () => m.job[0] !== before);
        clearInterval(growing);
        await until('the newest', () => job().height === chain.tip.height + 1);
        await until('the miner has it', () => upToDate(m));
        assert.equal(await m.submit(), true);
        await until('the block is recorded', () => shares.some((s) => s.block));
        assert.equal(m.closed, false);
        assert.equal(said('is of no use').length, 1);
        assert.ok(said('is of no use')[0].includes(why));
        assert.equal(said('Working with daemon 1').length, 1);
    });
}

test('the first comes back: not while it is behind, and only after it was good for a while', async () => {
    timeToLook(); // nothing hangs here: a slow look on a busy machine is not bad
    const { chain, A, B, inUse, said } = await running();
    await A.down();
    await until('the second takes over', () => inUse() === 1);
    A.follows = false;
    chain.grow(50);
    await A.up();
    await sleep(900);
    assert.equal(inUse(), 1, 'the first is 50 blocks behind');
    A.follows = true;
    const from = Date.now();
    const growing = setInterval(() => chain.grow(), 90);
    open.unshift(() => clearInterval(growing));
    await until('the first takes over again', () => inUse() === 0);
    assert.ok(Date.now() - from >= times.comeBack);
    await until('p2p', () => A.peers.size === 1 && B.peers.size === 0);
    assert.equal(
        said('daemon 0').filter((l) => /of use again/.test(l)).length,
        1
    );
});

test('the first gets every block a little later: it is neither left nor kept waiting for that', async (t) => {
    timeToLook(); // nothing hangs here: a slow look on a busy machine is not bad
    const { chain, A, B, inUse, said, pool } = await running();
    // A new block after each look, which the second has at once and the first
    // at the next look: at each look the first lacks the newest block, and has
    // every one that the second had at the look before.
    A.follows = B.follows = false;
    const STEP = 100; // of the pool's clock, from one look to the next
    let clock = false;
    const grow = () => {
        A.at = chain.blocks.length - 1;
        chain.grow();
        B.at = chain.blocks.length - 1;
        if (clock) t.mock.timers.tick(STEP);
    };
    pool.daemon.on('height', grow);
    open.unshift(() => pool.daemon.off('height', grow));
    const behind: number[] = []; // by how many blocks, when it is looked at
    A.answers.getblockcount = () =>
        void behind.push(B.tip.height - A.tip.height); // and the usual answer
    await until('20 looks', () => behind.length >= 20);
    assert.equal(inUse(), 0);
    assert.equal(said('of no use').length, 0);
    assert.deepEqual(new Set(behind.slice(1)), new Set([1]), `${behind}`);

    // Back as soon as it has been good for comeBack, by the pool's clock,
    // which goes on by one step a look: at the seventh look at it.
    await A.down();
    await until('the second takes over', () => inUse() === 1);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    clock = true;
    const stopClock = () => {
        if (!clock) return;
        clock = false;
        t.mock.timers.reset();
    };
    open.unshift(stopClock);
    const looks = behind.length;
    const back = new Promise<number>((resolve) =>
        pool.daemon.once('moved', () => resolve(behind.length))
    );
    await A.up();
    // Only against a hang: a look before the first one at it, and 7 more. The
    // clock stands still during a look, so that each of its questions (4 at
    // most) has all of lookAnswer.
    const looksAtMost = times.comeBack / STEP + 2;
    const at = await within(
        'the first takes over again',
        back,
        looksAtMost * (4 * times.lookAnswer + times.look)
    );
    stopClock();
    assert.equal(inUse(), 0);
    assert.equal(at - looks, times.comeBack / STEP + 1, `${behind}`);
    assert.deepEqual(new Set(behind.slice(looks, at)), new Set([1]));
});

test('the first is gone while the second is far behind: the second takes over when it has come up', async () => {
    const { chain, A, B, inUse, job, said } = await running();
    B.follows = false;
    chain.grow(50);
    await until('the second is of no use', () => said('daemon 1').length);
    await A.down();
    await until('nor is the first', () => said('daemon 0').length);
    await sleep(600);
    assert.equal(inUse(), 0);
    assert.equal(job().height, chain.tip.height + 1, 'no job of long ago');
    assert.deepEqual(
        said('daemon 1').map((line) => line.split('of no use: ')[1]),
        ['50 blocks behind']
    );
    B.follows = true;
    chain.grow();
    await until('the second takes over', () => inUse() === 1, 1000);
    await until('the newest job', () => job().height === chain.tip.height + 1);
});

test('the log says why; again when it is another reason for a while, and not for other numbers', async () => {
    const { chain, A, said } = await running();
    const why = () =>
        said('daemon 0')
            .filter((line) => line.includes('of no use'))
            .map((line) => line.split('of no use: ')[1]);
    await A.down();
    await until('it is gone', () => why().length === 1);
    A.mode = 'loading';
    await A.up();
    await until('it loads its index', () => why().length === 2);
    // Now this, now that: a line for each would help nobody.
    let n = 0;
    A.answers.getblockcount = () => ({
        __error: { code: -1, message: n++ % 2 ? 'this' : 'that' }
    });
    A.mode = 'ok';
    await until('twelve looks', () => n >= 12);
    assert.equal(why().length, 2);
    delete A.answers.getblockcount;
    A.follows = false;
    chain.grow(50);
    await until('it is behind', () => why().length === 3);
    const growing = setInterval(() => chain.grow(), 330); // each number stands for some looks
    open.unshift(() => clearInterval(growing));
    await sleep(1200);
    clearInterval(growing);
    assert.equal(why().length, 3);
    ['ECONNREFUSED', 'Loading block index', '50 blocks behind'].forEach(
        (text, i) => assert.ok(why()[i].includes(text), why()[i])
    );
    A.follows = true;
    chain.grow();
    await until('it is well', () =>
        said('daemon 0').some((line) => line.includes('of use again'))
    );
    assert.equal(why().length, 3);
});

test('a short pause does not move the pool', async () => {
    timeToLook(); // nothing hangs here: a slow look on a busy machine is not bad
    const { A, inUse, said } = await running();
    // two bad looks in a row, one short of a move; then it is well again
    let bad = 0;
    A.answers.getblockcount = () => {
        if (++bad === 2) delete A.answers.getblockcount;
        return { __error: { code: -28, message: 'Loading block index...' } };
    };
    await until('two bad looks', () => bad === 2);
    const looks = A.count('getblockcount');
    await until(
        'three looks after them',
        () => A.count('getblockcount') >= looks + 3
    );
    assert.equal(inUse(), 0);
    assert.equal(said('of no use').length, 0);
});

test('the second is on another branch of the same height: so is the job after the move', async () => {
    const { A, B, inUse, job } = await running();
    const branch = 'ab'.repeat(32);
    Object.defineProperty(B, 'tip', {
        value: { height: A.tip.height, hash: branch }
    });
    assert.notEqual(job().previousblockhash, branch);
    await A.down();
    await until('the second takes over', () => inUse() === 1);
    await until('the job', () => job().previousblockhash === branch);
});
test('the first was two blocks further, on a branch of its own: after the move the job is for the lower tip', async () => {
    const { chain, A, inUse, job, miner, shares, upToDate } = await running();
    const m = await miner();
    const branch = 'cd'.repeat(32);
    Object.defineProperty(A, 'tip', {
        value: { height: chain.tip.height + 2, hash: branch }
    });
    await until('the branch', () => job().previousblockhash === branch);
    assert.equal(job().height, chain.tip.height + 3);
    await A.down();
    await until('the job', () => job().previousblockhash === chain.tip.hash);
    assert.equal(inUse(), 1);
    assert.equal(job().height, chain.tip.height + 1);
    await until('the miner has it', () => upToDate(m));
    assert.equal(await m.submit(), true);
    await until('the block is recorded', () => shares.some((s) => s.block));
});
test('the same, and the first question for its job fails: the next look asks again', async () => {
    const { A, B, inUse, job, said } = await running({
        blockRefreshInterval: 0
    });
    const branch = 'ab'.repeat(32);
    Object.defineProperty(B, 'tip', {
        value: { height: A.tip.height, hash: branch }
    });
    B.mode = 'notemplate'; // the looks do not see it: its height is the same
    await A.down();
    const failed = 'getblocktemplate call failed for daemon instance 1';
    await until('the question that fails', () => said(failed).length);
    assert.equal(inUse(), 1);
    assert.notEqual(job().previousblockhash, branch);
    B.mode = 'ok';
    await until('the job', () => job().previousblockhash === branch);
    // and then no more; a look may have begun before the job came
    let asked: number | undefined;
    for (let tries = 0; asked !== B.count('getblocktemplate'); tries++) {
        assert.ok(tries < 5, 'each look asks for one');
        asked = B.count('getblocktemplate');
        await sleep(times.look * 4);
    }
});

test('back at the first without a job from the second in between, and the first is lower now: the job is for its tip', async () => {
    const { chain, A, B, inUse, job, said } = await running();
    B.mode = 'notemplate'; // the looks do not see it: its height is the same
    await A.down();
    const failed = 'getblocktemplate call failed for daemon instance 1';
    await until('the question that fails', () => said(failed).length);
    const branch = 'cd'.repeat(32);
    Object.defineProperty(A, 'tip', {
        value: { height: chain.tip.height - 2, hash: branch }
    });
    await A.up();
    await B.down();
    await until('the first again', () => inUse() === 0);
    await until('the job', () => job().previousblockhash === branch);
});
test('no p2p and no polling: a look brings the new job', async () => {
    const { chain, A, B } = await twoDaemons();
    const { started, job } = await startPool([A, B], { p2p: undefined });
    await started();
    chain.grow();
    await until('the new job', () => job().height === chain.tip.height + 1);
});

test('both are gone, then the second is back: it takes over', async () => {
    const { A, B, inUse } = await running();
    await A.down();
    await B.down();
    await sleep(500);
    assert.equal(inUse(), 0);
    await B.up();
    await until('the second takes over', () => inUse() === 1);
});

// --- the start

test('start: without the first', async () => {
    const { A, B } = await twoDaemons();
    await A.down();
    const { started, inUse } = await startPool([A, B]);
    await started();
    assert.equal(inUse(), 1);
    await until('p2p with the second', () => B.peers.size === 1);
});
test('start: the first hangs', async () => {
    const { A, B } = await twoDaemons();
    A.mode = 'hang';
    const { started, inUse } = await startPool([A, B]);
    await started();
    assert.equal(inUse(), 1);
});
test('start: the first is far behind', async () => {
    const { chain, A, B } = await twoDaemons();
    A.follows = false;
    chain.grow(30);
    const { started, inUse } = await startPool([A, B]);
    await started();
    assert.equal(inUse(), 1);
});
test('start: without the second, which is said once', async () => {
    const { A, B } = await twoDaemons();
    await B.down();
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await sleep(400);
    assert.equal(inUse(), 0);
    assert.equal(said('daemon 1').length, 1);
});
test('start: without both; the pool starts when one is there', async () => {
    const { A, B } = await twoDaemons();
    await A.down();
    await B.down();
    const p = await startPool([A, B]);
    await sleep(500);
    assert.equal(p.running(), false);
    assert.equal(p.said('of no use').length, 2);
    await B.up();
    await p.started(1000);
    assert.equal(p.inUse(), 1);
});
/** For a scene that is about the first daemon: on a busy machine a look at it
 *  can take longer than these tests allow. */
function timeToLook() {
    times.lookAnswer = 5000;
    open.push(() => (times.lookAnswer = 150));
}
const starts: Array<[string, (asked: any, daemon: MockDaemon) => boolean]> = [
    ['what it knows of its coin', (asked) => Array.isArray(asked)],
    [
        'its first job',
        (asked, daemon) =>
            asked.method === 'getblocktemplate' &&
            daemon.count('getnetworkinfo') > 0
    ]
];
for (const [what, isIt] of starts)
    test(`start: the first goes away when it is asked for ${what}: the pool starts with the second`, async () => {
        timeToLook();
        const { A, B } = await twoDaemons();
        const { serve } = A;
        let gone = false;
        A.serve = async (asked, res) => {
            gone ||= isIt(asked, A);
            if (gone) res.destroy();
            else await serve.call(A, asked, res);
        };
        const { started, inUse, logs, miner, upToDate } = await startPool([
            A,
            B
        ]);
        await started();
        assert.ok(gone, 'the first went away');
        assert.equal(inUse(), 1);
        const errors = logs.filter((line) => /^error: .*start/.test(line));
        assert.equal(errors.length, 1, logs.join('\n'));
        const m = await miner();
        await until('the job of the second', () => upToDate(m));
        assert.equal(await m.submit(), true);
    });
test('start: the first loads its index again when it is asked what it knows: the pool starts with the second', async () => {
    timeToLook();
    const { A, B } = await twoDaemons();
    const { serve } = A;
    A.serve = async (asked, res) => {
        if (Array.isArray(asked)) A.mode = 'loading';
        await serve.call(A, asked, res);
    };
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    assert.equal(inUse(), 1);
    assert.equal(said('error with init RPC validateaddress').length, 1);
});
test('start: the first hangs when it is asked what it knows: the pool starts with the second', async () => {
    timeToLook();
    const { A, B } = await twoDaemons();
    const { serve } = A;
    A.serve = async (asked, res) => {
        // the last question of the first look at it: the next looks are
        // short, for they will hang
        if (asked.method === 'validateaddress') times.lookAnswer = 150;
        if (Array.isArray(asked)) A.mode = 'hang';
        await serve.call(A, asked, res);
    };
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    assert.equal(A.mode, 'hang', 'it was asked');
    assert.equal(said('Working with daemon 0').length, 1);
    assert.equal(inUse(), 1);
});
test('start: the first gives no work after the first look at it, and its height stays: the pool starts with the second', async () => {
    timeToLook();
    const { A, B } = await twoDaemons();
    const { serve } = A;
    A.serve = async (asked, res) => {
        if (Array.isArray(asked)) A.mode = 'notemplate';
        await serve.call(A, asked, res);
    };
    const { started, inUse, said } = await startPool([A, B]);
    await started(8000); // "not connected!": it waits for five seconds
    assert.equal(A.mode, 'notemplate', 'it was asked');
    assert.equal(said('Working with daemon 0').length, 1);
    assert.equal(inUse(), 1);
});

test('the second is the daemon of another coin: it is never used', async () => {
    const { A, B } = await twoDaemons();
    B.answers = {
        validateaddress: () => ({ isvalid: false }),
        getblockcount: () => 5000000 // no reason to call the first late
    };
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await sleep(400);
    assert.equal(inUse(), 0);
    assert.equal(said('of no use').length, 1);
    assert.ok(said('of no use')[0].includes('another coin?'));
    await A.down();
    await sleep(600);
    assert.equal(inUse(), 0);
});
test('the second is on another chain of the same coin, a longer one: it is never used', async () => {
    const { chain, A, B } = await twoDaemons();
    const other = 'ee'.repeat(32);
    B.answers = { getblockhash: () => other, getblockcount: () => 5000000 };
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await sleep(400);
    assert.equal(inUse(), 0);
    assert.equal(said('of no use').length, 1);
    assert.ok(
        said('daemon 1')[0].includes(
            `on another chain (${other}, not ${chain.genesis})`
        )
    );
    await A.down();
    await sleep(600);
    assert.equal(inUse(), 0);
});
test('the first comes back on another chain: the second goes on', async () => {
    const { A, inUse, said } = await running();
    await A.down();
    await until('the second takes over', () => inUse() === 1);
    A.answers.getblockhash = () => 'ee'.repeat(32);
    await A.up();
    await sleep(times.comeBack + 600);
    assert.equal(inUse(), 1);
    assert.ok(said('daemon 0').at(-1)!.includes('on another chain'));
    assert.equal(said('daemon 1').length, 1, 'that it works');
});
for (const [mode, why] of [
    ['401', 'wrong RPC user or password'],
    ['html', 'HTTP 502, not an RPC answer']
] as const) {
    test(`the second answers ${mode}: the first goes on`, async () => {
        const { A, B } = await twoDaemons();
        B.mode = mode;
        const p = await startPool([A, B]);
        await p.started();
        const m = await p.miner();
        assert.equal(await m.submit(), true);
        await until('the share', () => p.shares.length === 1);
        assert.equal(p.shares[0].block, true);
        assert.equal(p.inUse(), 0);
        assert.equal(p.said('of no use').length, 1);
        assert.ok(p.said('of no use')[0].includes(why));
    });
}

// --- a found block

async function findBlock(prepare: (A: MockDaemon, B: MockDaemon) => unknown) {
    const p = await running();
    const m = await p.miner();
    const solution = m.solve();
    await prepare(p.A, p.B);
    const from = Date.now();
    assert.equal(await m.submit(solution), true);
    await until('the share', () => p.shares.length);
    const took = Date.now() - from;
    await sleep(500); // whatever comes late
    return { ...p, took };
}

test('a block goes to both and is recorded once', async () => {
    const { A, B, shares } = await findBlock(() => {});
    assert.equal(shares.length, 1);
    assert.equal(shares[0].block, true);
    assert.equal(shares[0].tx, `coinbase of ${shares[0].hash.slice(0, 8)}`);
    // One each, and the question at the start to the first
    assert.deepEqual(
        [A, B].map((d) => d.count('submitblock')),
        [2, 1]
    );
});
/** It has the block; 1 confirmation and more: on its chain. */
const kept =
    (confirmations?: number) =>
    ([hash]: string[]) => ({ hash, confirmations, tx: ['coinbase of it'] });
const blocks: Array<[string, (A: MockDaemon, B: MockDaemon) => unknown]> = [
    ['the first is gone', (A) => A.down()],
    ['the first hangs', (A) => (A.mode = 'hang')],
    [
        'the first rejects it',
        (A) => (A.answers.submitblock = () => 'prev-blk-not-found')
    ],
    [
        'the first has an error',
        (A) =>
            (A.answers.submitblock = () => ({
                __error: { code: -22, message: 'Block decode failed' }
            }))
    ],
    [
        'the first takes it, its answer is lost, and the second rejects it',
        (A, B) => {
            A.lose = 'submitblock';
            B.answers.submitblock = () => 'rejected';
        }
    ],
    [
        'the first takes it and is gone',
        (A) =>
            (A.answers.submitblock = () => {
                setImmediate(() => A.down());
                return undefined;
            })
    ],
    ['the second is gone', (_A, B) => B.down()],
    ['the second hangs', (_A, B) => (B.mode = 'hang')],
    [
        'both have it on their chain already, and reject it (old ones do)',
        (A, B) => {
            A.answers.submitblock = B.answers.submitblock = () => 'rejected';
            A.answers.getblock = B.answers.getblock = kept(1);
        }
    ]
];
for (const [name, prepare] of blocks) {
    test(`a block, ${name}: it is recorded, at once and once`, async () => {
        const { shares, took, said } = await findBlock(prepare);
        assert.equal(shares.length, 1);
        assert.equal(shares[0].block, true);
        assert.match(shares[0].tx, /^coinbase of/);
        assert.ok(took < times.answer, `${took} ms`);
        assert.equal(said('No daemon took').length, 0);
    });
}
test('a block that each daemon has from the other already ("duplicate") is recorded', async () => {
    const { A, B, shares, said } = await findBlock((A, B) => {
        for (const daemon of [A, B]) {
            const { own } = daemon;
            daemon.answers.submitblock = () => 'duplicate';
            daemon.answers.getblock = ([hash]) => ({ hash, tx: ['coinbase'] });
            assert.equal(own.size, 0);
        }
    });
    assert.equal(shares.length, 1);
    assert.equal(shares[0].block, true);
    // the second is not asked when the answer of the first came before its own
    const asked = A.count('getblock') + B.count('getblock');
    assert.ok(asked === 1 || asked === 2, `${asked}`);
    assert.equal(said('rejected').length, 0, 'no reason to worry');
});
test('a block that the second takes when the first has it already: nobody asks the second for it', async () => {
    const { shares, B } = await findBlock((_A, B) => {
        B.hold = (method) =>
            method === 'submitblock' ? sleep(100) : undefined;
    });
    assert.deepEqual(
        shares.map(({ valid, block }) => [valid, block]),
        [[true, true]]
    );
    assert.deepEqual([B.count('submitblock'), B.count('getblock')], [1, 0]);
});
test('a block that nobody takes: an error says so, and the share counts', async () => {
    const { shares, said } = await findBlock((A, B) => {
        A.answers.submitblock = B.answers.submitblock = () => 'rejected';
    });
    assert.deepEqual(
        shares.map(({ valid, block }) => [valid, block]),
        [[true, false]]
    );
    assert.equal(said('error: No daemon took the block').length, 1);
});
// Off the chain: -1 from most, 0 or nothing from some old ones
for (const confirmations of [-1, 0, undefined])
    test(`a block that both refuse and keep, with ${confirmations} confirmations: it is not recorded, and the share counts`, async () => {
        const { shares, said } = await findBlock((A, B) => {
            A.answers.submitblock = () => 'bad-cb-payee';
            B.answers.submitblock = () => 'rejected';
            A.answers.getblock = B.answers.getblock = kept(confirmations);
        });
        assert.deepEqual(
            shares.map(({ valid, block }) => [valid, block]),
            [[true, false]]
        );
        assert.equal(said('error: No daemon took the block').length, 1);
    });
test('a block that came second on both: it is recorded, for it may win yet', async () => {
    const { shares } = await findBlock((A, B) => {
        A.answers.submitblock = B.answers.submitblock = () => 'inconclusive';
        A.answers.getblock = B.answers.getblock = kept(-1);
    });
    assert.deepEqual(
        shares.map(({ valid, block }) => [valid, block]),
        [[true, true]]
    );
});
test('a block while both hang: the error comes in the end, and the share counts', async () => {
    const { shares, said } = await findBlock((A, B) => {
        A.mode = B.mode = 'hang';
    });
    assert.deepEqual(
        shares.map(({ valid, block }) => [valid, block]),
        [[true, false]]
    );
    assert.equal(said('error: No daemon took the block').length, 1);
});
// Longer than any other answer may take
const slow: typeof blocks = [
    [
        'both stand still, and take it when they go on',
        (A, B) => {
            const goOn = sleep(times.answer * 2 + 300); // two questions to each
            A.hold = B.hold = () => goOn;
        }
    ],
    [
        'the second rejects it, and the first takes it and stands still when it is asked for it',
        (A, B) => {
            B.answers.submitblock = () => 'rejected';
            A.hold = (method) =>
                method === 'getblock' ? sleep(times.answer + 300) : undefined;
        }
    ]
];
for (const [name, prepare] of slow)
    test(`a block, ${name}: it is recorded, once`, async () => {
        times.block = 5000;
        open.push(() => (times.block = 400));
        const { shares, took, said } = await findBlock(prepare);
        assert.deepEqual(
            shares.map(({ valid, block }) => [valid, block]),
            [[true, true]]
        );
        assert.ok(took > times.answer, `${took} ms`);
        assert.equal(said('No daemon took').length, 0);
    });
test('a block to which nobody says no, and that nobody has: the share counts, the block does not', async () => {
    const { shares } = await findBlock((A, B) => {
        A.answers.submitblock = B.answers.submitblock = () => 'inconclusive';
    });
    assert.deepEqual(
        shares.map(({ valid, block }) => [valid, block]),
        [[true, false]]
    );
});

test('the second has a port that is none: the first goes on, and its block is recorded', async () => {
    const { A, B } = await twoDaemons();
    const p = await startPool([A, B], {
        daemons: [A.rpcPort, 70000].map((port) => ({
            host: HOST,
            port,
            user: 'u',
            password: 'p'
        }))
    });
    await p.started();
    const m = await p.miner();
    assert.equal(await m.submit(m.solve()), true);
    await until('the share', () => p.shares.length, 1000);
    await sleep(times.lookAnswer * 3);
    assert.deepEqual(
        p.shares.map(({ valid, block }) => [valid, block]),
        [[true, true]]
    );
    const none = `daemon 1 (${HOST}:70000) is of no use: Port should be`;
    assert.equal(p.said(none).length, 1);
});

for (const back of [false, true])
    test(`a template that the first was asked for before the move is dropped${back ? ', also when it is in use again' : ''}`, async () => {
        times.answer = 5000;
        open.push(() => (times.answer = 400));
        const { chain, A, B, inUse, job, pool } = await running();
        const { serve } = A;
        let release: (() => void) | undefined;
        A.serve = async (asked, res) => {
            if (asked.method !== 'getblocktemplate' || release)
                return serve.call(A, asked, res);
            // this answer comes late: a template far ahead, which would win
            await new Promise<void>((resolve) => (release = resolve));
            const result = {
                ...job(),
                height: 9001,
                previousblockhash: 'cd'.repeat(32)
            };
            res.end(JSON.stringify({ result, error: null }));
        };
        pool.processBlockNotify('00', 'test');
        await until('the question', () => release);
        A.mode = 'loading';
        await until('the second takes over', () => inUse() === 1);
        if (back) {
            A.mode = 'ok';
            B.mode = 'loading';
            await until('the first again', () => inUse() === 0);
        }
        release!();
        await sleep(200);
        assert.equal(job().height, chain.tip.height + 1);
    });

// --- one daemon: nothing changes

test('one daemon: no looks, and a block is recorded', async () => {
    const { A } = await twoDaemons();
    const { started, miner, shares } = await startPool([A]);
    await started();
    const m = await miner();
    await sleep(400);
    assert.deepEqual(A.calls, [
        'getnetworkinfo',
        'validateaddress',
        'getdifficulty',
        'getnetworkinfo',
        'getmininginfo',
        'getnetworkhashps',
        'submitblock',
        'getblocktemplate',
        'getblocktemplate'
    ]);
    assert.equal(await m.submit(), true);
    await until('the share', () => shares.length === 1);
    assert.equal(shares[0].block, true);
    assert.equal(A.count('submitblock'), 2);
    assert.equal(A.count('getblock'), 1);
});
test('one daemon: a template that is behind the job is dropped', async () => {
    const { chain, A } = await twoDaemons();
    const { started, pool, job } = await startPool([A]);
    await started();
    const { jobId } = pool.jobManager.currentJob;
    Object.defineProperty(A, 'tip', {
        configurable: true,
        value: { height: chain.tip.height - 1, hash: 'cd'.repeat(32) }
    });
    const asked = A.count('getblocktemplate');
    pool.processBlockNotify('ee'.repeat(32), 'a test');
    await until('asked', () => A.count('getblocktemplate') > asked);
    await sleep(50);
    assert.equal(pool.jobManager.currentJob.jobId, jobId);
    delete (A as any).tip;
    chain.grow();
    await until('the next', () => job().height === chain.tip.height + 1);
});
test('one daemon gives an empty template: that is an error, and the job stays', async () => {
    const { A } = await twoDaemons();
    const { started, pool, said } = await startPool([A]);
    await started();
    const { jobId } = pool.jobManager.currentJob;
    A.answers.getblocktemplate = () => ({});
    pool.processBlockNotify('ee'.repeat(32), 'a test');
    await until('the error', () => said('"it gives no work"').length);
    assert.equal(pool.jobManager.currentJob.jobId, jobId);
});
test('one daemon goes away while it is still catching up at the start: the pool waits for it', async () => {
    const { A } = await twoDaemons();
    A.answers = {
        getblocktemplate: () => ({
            __error: { code: -10, message: 'downloading blocks...' }
        }),
        getblockchaininfo: () => ({ blocks: 500 }),
        getpeerinfo: () => [{ startingheight: 1000 }]
    };
    const progress = 'Downloaded 50.00% of blockchain from 1 peers';
    const { ...answers } = A.answers;
    for (const method of ['getblockchaininfo', 'getpeerinfo'])
        for (const empty of [false, true]) {
            A.lose = empty ? undefined : method;
            A.answers = { ...answers, ...(empty && { [method]: () => null }) };
            // one pool at a time: each of them asks again every 5 s
            const before = A.count(method);
            const { said, stop } = await startPool([A]);
            await until('it waits', () => said('still syncing').length);
            await until(method, () => A.count(method) > before);
            await sleep(50);
            await stop();
            assert.equal(said('still syncing').length, 1);
            assert.equal(said('of blockchain').length, 0);
        }
    // and it goes on: when the answers are there again, it says how far it is
    A.lose = 'getpeerinfo';
    A.answers = answers;
    const before = A.count('getpeerinfo');
    const { said } = await startPool([A]);
    await until('the lost answer', () => A.count('getpeerinfo') > before);
    A.lose = undefined;
    await until('how far it is', () => said(progress).length, 8000);
});
test('one daemon: a block that it rejects leaves no share', async () => {
    const { A } = await twoDaemons();
    const { started, miner, shares, said } = await startPool([A]);
    await started();
    const m = await miner();
    A.answers.submitblock = () => 'rejected';
    assert.equal(await m.submit(), true);
    await sleep(300);
    assert.equal(shares.length, 0);
    assert.equal(
        said('error: Daemon instance 0 rejected a supposedly valid block')
            .length,
        1
    );
});
test('one daemon: "duplicate" is a rejection, as before', async () => {
    const { A } = await twoDaemons();
    const { started, miner, shares, said } = await startPool([A]);
    await started();
    const m = await miner();
    A.answers.submitblock = () => 'duplicate';
    assert.equal(await m.submit(), true);
    await sleep(300);
    assert.equal(shares.length, 0);
    assert.equal(said('rejected a supposedly valid block').length, 1);
});
// The payments have one daemon only. One that is told to stop answers "503" in
// HTML, and one that dies breaks off; they waited for the rest until the pool
// was started again.
for (const [mode, why] of [
    ['html', 'HTTP 502, not an RPC answer'],
    ['cut', 'the answer broke off'],
    ['401', 'wrong RPC user or password']
] as const) {
    test(`one daemon answers ${mode}: that is an error, once`, async () => {
        const { A } = await twoDaemons();
        const daemon = new (daemonModule as any).interface(
            [{ host: HOST, port: A.rpcPort, user: 'u', password: 'p' }],
            () => {}
        );
        const said: Record<string, any[]> = { list: [], one: [], batch: [] };
        const ask = () => {
            daemon.cmd('getblockcount', [], (results: any) =>
                said.list.push(results[0].error)
            );
            daemon.cmd(
                'getblockcount',
                [],
                (result: any) => said.one.push(result.error),
                true
            );
            daemon.batchCmd(
                [
                    ['getblockcount', []],
                    ['getdifficulty', []]
                ],
                (error: any, results: any) =>
                    said.batch.push(error || results.length)
            );
        };
        ask();
        await sleep(100);
        assert.deepEqual(said, { list: [null], one: [null], batch: [2] });
        A.mode = mode;
        ask();
        await sleep(100);
        for (const [, error, ...more] of Object.values<any[]>(said)) {
            assert.equal(error.message, why);
            assert.deepEqual(more, []);
        }
    });
}
test('after which errors a payment may have been sent', () => {
    for (const [error, may] of [
        [null, false],
        [{ code: -6, message: 'Insufficient funds' }, false],
        [{ type: 'offline', message: 'ECONNREFUSED' }, false],
        [{ type: 'unauthorized', message: 'wrong RPC user...' }, false],
        [{ message: 'upstream reset' }, true], // of something in between
        ['Bad Gateway', true],
        [{ type: 'request error', message: 'the answer broke off' }, true],
        [{ type: 'timeout', message: 'no answer in 30 s' }, true]
    ] as const)
        assert.equal(mayBeDone(error), may, JSON.stringify(error));
});

/** A daemon interface with one daemon that answers everything with this text. */
async function says(text: string) {
    const server = http.createServer((req, res) =>
        req.resume().on('end', () => res.end(text))
    );
    open.push(
        () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            })
    );
    await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
    const { port } = server.address() as net.AddressInfo;
    return new (daemonModule as any).interface(
        [{ host: HOST, port }],
        () => {}
    );
}
/**
 * A port that nothing listens on, and that nothing can listen on while the
 * test runs: it is the own port of a connection of ours.
 */
async function closedPort() {
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
    const { port } = server.address() as net.AddressInfo;
    const client = net.connect(port, HOST).on('error', () => {});
    open.push(() => {
        client.destroy();
        for (const socket of sockets) socket.destroy();
        return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await within(
        'the connection that holds the port',
        new Promise((resolve) => client.once('connect', resolve))
    );
    return client.localPort!;
}
test('without a connection nothing was sent, whatever the reason', async (t) => {
    const ask = (instance: any) =>
        within(
            'the answer',
            new Promise<any>((resolve) =>
                new (daemonModule as any).interface([instance], () => {}).cmd(
                    'sendmany',
                    [],
                    (result: any) => resolve(result.error),
                    true
                )
            )
        );
    const port = await closedPort();
    const errors = [await ask({ host: HOST, port })];

    // two addresses, and no connection at either of them
    let answer: any[] = [
        null,
        [
            { address: `::ffff:${HOST}`, family: 6 }, // the same, over IPv6 if there is any
            { address: HOST, family: 4 }
        ]
    ];
    t.mock.method(dns, 'lookup', (_name: any, _options: any, done: any) =>
        done(...answer)
    );
    errors.push(await ask({ host: 'two.test', port }));
    const none = new Error('getaddrinfo ENOTFOUND two.test');
    answer = [Object.assign(none, { syscall: 'getaddrinfo' })];
    errors.push(await ask({ host: 'two.test', port }));
    for (const error of errors) {
        assert.equal(error.type, 'offline');
        assert.ok(error.message, 'the log says why');
    }
});
test('a batch that is not answered one by one is an error', async () => {
    for (const text of [
        '{"result":7,"error":null,"id":1}',
        '[{"result":7,"error":null,"id":1}]',
        '[]'
    ]) {
        const daemon = await says(text);
        const error = await new Promise((resolve) =>
            daemon.batchCmd(
                [
                    ['getblockcount', []],
                    ['getdifficulty', []]
                ],
                resolve
            )
        );
        assert.deepEqual(error, {
            type: 'request error',
            message: text.startsWith('[')
                ? 'not an answer to each request'
                : 'HTTP 200, not an RPC answer'
        });
    }
});
test('an answer without a result and without an error is none', async () => {
    const ask = async (text: string, method: string) => {
        const daemon = await says(text);
        return new Promise<any>((resolve) =>
            daemon.cmd(method, [], (results: any) => resolve(results[0]))
        );
    };
    for (const text of [
        '{}',
        '{"status":"unavailable"}',
        '"ok"',
        '7',
        '',
        '[]',
        '[{"result":7,"error":null,"id":1}]'
    ]) {
        const { error } = await ask(text, 'sendmany');
        assert.deepEqual(error, {
            type: 'request error',
            message: 'HTTP 200, not an RPC answer'
        });
    }
    // some leave out what is null
    for (const text of [
        '{"result":null,"error":null,"id":1}',
        '{"result":null,"id":1}',
        '{"error":null,"id":1}'
    ]) {
        const { error, response } = await ask(text, 'submitblock');
        assert.deepEqual([!error, response ?? null], [true, null], text);
    }
});
test('a daemon that tells no height is not used', async () => {
    const logs: string[] = [];
    let asked = 0;
    const daemon = new (daemonModule as any).interface(
        [{ port: 1 }, { port: 2 }],
        (_: string, line: string) => logs.push(line),
        async (_ask: any, _last: any, { index }: any) =>
            index ? 7 : [undefined, null, '8', NaN][asked++ % 4]
    );
    daemon.init();
    await sleep(times.look * 8);
    daemon.stop();
    assert.ok(asked > 4, `${asked} looks`);
    assert.deepEqual(logs, [
        'daemon 0 (127.0.0.1:1) is of no use: it tells no height',
        'Working with daemon 1 (127.0.0.1:2)'
    ]);
});
test('a daemon that tells no height does not name the chain of the pool', async () => {
    const logs: string[] = [];
    const daemon = new (daemonModule as any).interface(
        [{ port: 1 }, { port: 2 }],
        (_: string, line: string) => logs.push(line),
        async (_ask: any, _last: any, instance: any) => {
            instance.chain = `chain ${instance.index}`;
            return instance.index ? 7 : null;
        }
    );
    daemon.init();
    await sleep(times.look * 3);
    daemon.stop();
    assert.deepEqual(logs, [
        'daemon 0 (127.0.0.1:1) is of no use: it is on another chain (chain 0, not chain 1)',
        'Working with daemon 1 (127.0.0.1:2)'
    ]);
});
test('a daemon that cannot name its chain leaves that to the next one', async () => {
    const logs: string[] = [];
    const daemon = new (daemonModule as any).interface(
        [{ port: 1 }, { port: 2 }, { port: 3 }],
        (_: string, line: string) => logs.push(line),
        async (_ask: any, _last: any, instance: any) => {
            const { index } = instance;
            instance.chain = [undefined, 'ours', 'another'][index];
            return [7, 7, 7000][index];
        }
    );
    daemon.init();
    await sleep(times.look * 6);
    daemon.stop();
    assert.equal(daemon.inUse().index, 0);
    assert.deepEqual(logs, [
        'daemon 2 (127.0.0.1:3) is of no use: it is on another chain (another, not ours)',
        'Working with daemon 0 (127.0.0.1:1)'
    ]);
});
test('a daemon that writes -nan', async () => {
    const daemon = await says(
        '{"result":{"stakeweight":-nan,"supply":-nan},"error":null,"id":1}'
    );
    const [{ error, response }] = await new Promise<any>((resolve) =>
        daemon.cmd('getmininginfo', [], resolve)
    );
    assert.equal(error, null);
    assert.deepEqual(response, { stakeweight: 0, supply: 0 });
});
test('an error in a listener is logged, and ends neither the looks nor the process', () => {
    const { stdout, stderr } = spawnSync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `const { times, default: daemon } = await import('${import.meta.resolve('../src/daemon.ts')}');
            times.look = 10;
            let looks = 0, logged = 0;
            const log = (severity, line) => { logged += severity === 'error' && line.includes('of a listener'); };
            const d = new daemon.interface([{}, {}], log, async () => ++looks);
            d.on('height', () => { throw new Error('of a listener'); });
            d.init();
            setTimeout(() => { console.log(JSON.stringify([looks > 10, logged > 5])); process.exit(); }, 500);`
        ],
        { encoding: 'utf8' }
    );
    assert.equal(stdout.trim(), '[true,true]', stderr);
});
