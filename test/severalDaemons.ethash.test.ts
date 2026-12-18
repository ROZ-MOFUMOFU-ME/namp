import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';

import { times } from '../src/daemon.ts';
import { createEthashPool } from '../src/ethashPool.ts';
import { HOST, sleep, until, within } from './helpers/mockNetwork.ts';

const native = createRequire(import.meta.url)('../native/index.cjs');

/*
 * An Ethash pool with two nodes in "daemons". Unlike a Bitcoin-type block, a
 * solution is of use only to a node that made the same work.
 */

Object.assign(times, {
    look: 60,
    lookAnswer: 150,
    answer: 400,
    block: 400,
    comeBack: 600
});

const POOL = '0x' + 'aB'.repeat(20);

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

const failure = (code: number, message: string) => ({
    __error: { code, message }
});

/** A geth-family node: makes its own work for the height it is at. */
class MockNode {
    height = 1000;
    etherbase = POOL.toLowerCase();
    chainId?: string = '0x149';
    mining = true;
    minerApi = true;
    workItems = 4; // older nodes give 3: without the height
    port = 0;
    calls: string[] = [];
    made = new Set<string>();
    taken: string[] = [];
    hold?: (method: string) => Promise<unknown> | undefined;
    once?: any; // the next answer, whatever the question is
    private work: any[] = [];
    private server?: http.Server;

    async up() {
        this.server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => (body += chunk));
            req.on('end', async () => {
                const { id, method, params } = JSON.parse(body);
                this.calls.push(method);
                await this.hold?.(method);
                if (res.destroyed) return; // the one who asked has given up: it is not done
                const result = this.once ?? this.answer(method, params);
                this.once = undefined;
                res.end(
                    JSON.stringify(
                        result?.__error
                            ? { id, error: result.__error }
                            : { id, result: result ?? null }
                    )
                );
            });
        });
        await new Promise<void>((resolve) =>
            this.server!.listen(this.port, HOST, resolve)
        );
        this.port = (this.server.address() as net.AddressInfo).port;
        return this;
    }
    async down() {
        const { server } = this;
        this.server = undefined;
        if (!server) return;
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    count(method: string) {
        return this.calls.filter((m) => m === method).length;
    }
    get header() {
        this.answer('eth_getWork', []);
        return this.work[0];
    }
    private answer(method: string, params: any[]): any {
        switch (method) {
            case 'eth_getWork':
                if (!this.mining)
                    return failure(-32000, 'no mining work available yet');
                if (Number(this.work[3]) !== this.height) {
                    const header =
                        '0x' + crypto.randomBytes(32).toString('hex');
                    this.made.add(header);
                    this.work = [
                        header,
                        '0x' + '00'.repeat(32),
                        '0x' + 'ff'.repeat(32), // every share is a block
                        '0x' + this.height.toString(16)
                    ];
                }
                return this.work.slice(0, this.workItems);
            case 'eth_chainId':
                if (this.chainId === 'busy') return failure(-32000, 'too busy');
                return (
                    this.chainId ??
                    failure(-32601, 'the method eth_chainId is not there')
                );
            case 'eth_blockNumber':
                return '0x' + (this.height - 1).toString(16);
            case 'eth_coinbase':
                return this.etherbase;
            case 'eth_submitWork':
                if (!this.made.has(params[1])) return false;
                this.taken.push(params[1]);
                return true;
            case 'miner_setEtherbase':
            case 'miner_start':
                if (!this.minerApi)
                    return failure(-32601, `the method ${method} is not there`);
                if (method === 'miner_setEtherbase')
                    this.etherbase = params[0].toLowerCase();
                else this.mining = params[0] === 0;
                return true;
        }
        return null;
    }
}

async function twoNodes() {
    const [A, B] = [new MockNode(), new MockNode()];
    open.push(
        () => A.down(),
        () => B.down()
    );
    await A.up();
    await B.up();
    return { A, B };
}

async function startPool(nodes: MockNode[], blockRefreshInterval = 20) {
    const pool: any = createEthashPool(
        {
            coin: { name: 'mock', symbol: 'MOCK', algorithm: 'ethash' },
            address: POOL,
            blockRefreshInterval,
            daemons: nodes.map(({ port }) => ({ host: HOST, port }))
        },
        () => {}
    );
    const logs: string[] = [];
    const shares: any[] = [];
    let running = false;
    pool.on('log', (severity: string, text: string) =>
        logs.push(`${severity}: ${text}`)
    );
    pool.on('share', (data: any, accepted: any) =>
        shares.push({ height: data.height, accepted })
    );
    pool.on('started', () => (running = true));
    open.unshift(() => pool.stop());
    pool.start();
    return {
        pool,
        logs,
        shares,
        said: (text: string) => logs.filter((line) => line.includes(text)),
        running: () => running,
        started: () => until('the pool starts', () => running),
        inUse: () => pool.daemon.inUse()?.index,
        work: () => pool.jobManager.currentWork,
        /** A miner solves this work and hands it in. */
        solve(work = pool.jobManager.currentWork) {
            const nonce = crypto.randomBytes(8);
            const mined = native.ethash_hash(
                Buffer.from(work.headerHash.slice(2), 'hex'),
                Buffer.from(nonce).reverse(),
                0
            );
            return within(
                'the verdict on the share',
                new Promise<any>((resolve) =>
                    pool.processShare(
                        {
                            headerHash: work.headerHash,
                            nonce: '0x' + nonce.toString('hex'),
                            mixHash: '0x' + mined.subarray(32).toString('hex'),
                            difficulty: 1e-9
                        },
                        resolve
                    )
                ),
                10000
            );
        }
    };
}

test('the first gives the work and takes the block, which is reported once', async () => {
    const { A, B } = await twoNodes();
    const { started, work, solve, shares, inUse } = await startPool([A, B]);
    await started();
    await sleep(200);
    assert.equal(inUse(), 0);
    assert.equal(work().headerHash, A.header);
    assert.equal((await solve()).accepted, true);
    await sleep(100);
    assert.deepEqual(shares, [{ height: 1000, accepted: true }]);
    assert.deepEqual([A.taken.length, B.taken.length], [1, 0]);
});

test('both made the same work, and both take the block: it is reported once', async () => {
    const { A, B } = await twoNodes();
    const { started, work, solve, shares } = await startPool([A, B]);
    await started();
    B.made.add(work().headerHash);
    assert.equal((await solve()).accepted, true);
    await sleep(100);
    assert.deepEqual(shares, [{ height: 1000, accepted: true }]);
    assert.deepEqual([A.taken.length, B.taken.length], [1, 1]);
});

test('the one that does not know the work says no first: the block counts', async () => {
    const { A, B } = await twoNodes();
    const { started, solve, shares } = await startPool([A, B]);
    await started();
    A.hold = (method) => (method === 'eth_submitWork' ? sleep(50) : undefined);
    assert.equal((await solve()).accepted, true);
    await sleep(100);
    assert.deepEqual(shares, [{ height: 1000, accepted: true }]);
    assert.equal(B.count('eth_submitWork'), 1);
});

test('the first stands still when a solution comes, for longer than any other answer may take: it takes the block when it goes on', async () => {
    times.block = 5000;
    open.push(() => (times.block = 400));
    const { A, B } = await twoNodes();
    const { started, solve, shares, inUse } = await startPool([A, B]);
    await started();
    const goOn = sleep(times.answer + 300);
    A.hold = () => goOn;
    const { accepted } = await solve();
    assert.equal(inUse(), 1, 'the second does the work by then');
    assert.equal(accepted, true);
    await sleep(100);
    assert.deepEqual(shares, [{ height: 1000, accepted: true }]);
});

test('the first is gone when a solution comes: the second takes it, if it made the same work', async () => {
    const { A, B } = await twoNodes();
    const p = await startPool([A, B]);
    await p.started();
    await A.down();
    assert.equal((await p.solve()).accepted, false);
    B.made.add(p.work().headerHash);
    assert.equal((await p.solve()).accepted, true);
    assert.deepEqual(
        p.shares.map(({ accepted }) => accepted),
        [false, true]
    );
});

test('the first is gone: the second gives the work, at once, and takes the block', async () => {
    const { A, B } = await twoNodes();
    const p = await startPool([A, B], 60000);
    await p.started();
    const old = p.work();
    await A.down();
    await until('the second takes over', () => p.inUse() === 1);
    await until('its work', () => p.work().headerHash === B.header, 100);
    assert.equal((await p.solve()).accepted, true);
    assert.equal(B.taken.length, 1);
    // The node that made the work before still takes a solution of it
    await A.up();
    assert.equal((await p.solve(old)).accepted, true);
    assert.deepEqual(A.taken, [old.headerHash]);
    assert.equal(p.shares.length, 2);
});

test('the first falls behind: the second takes over', async () => {
    const { A, B } = await twoNodes();
    const { started, inUse, work, said } = await startPool([A, B]);
    await started();
    B.height += 1;
    await until('the second takes over', () => inUse() === 1);
    await until('its work', () => work().height === 1001);
    assert.ok(said('daemon 0').some((line) => line.includes('lacks a block')));
});

test('the same with nodes that give the work without its height', async () => {
    const { A, B } = await twoNodes();
    A.workItems = B.workItems = 3;
    const { started, inUse } = await startPool([A, B]);
    await started();
    await sleep(200);
    assert.equal(inUse(), 0);
    B.height += 1;
    await until('the second takes over', () => inUse() === 1);
});

test('what is no work is of no use', async () => {
    const { A, B } = await twoNodes();
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    A.workItems = 0;
    await until('the second takes over', () => inUse() === 1);
    assert.ok(said('daemon 0').at(-2)!.includes('eth_getWork is no work'));
});

test('a node on another chain is never used, not even after the first is gone', async () => {
    const { A, B } = await twoNodes();
    B.chainId = '0x1';
    B.height = 5000000;
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await sleep(300);
    assert.equal(inUse(), 0);
    assert.ok(said('daemon 1')[0].includes('another chain (0x1, not 0x149)'));
    await A.down();
    await sleep(600);
    assert.equal(inUse(), 0);
});
test('a node that cannot tell its chain just now is of no use yet', async () => {
    const { A, B } = await twoNodes();
    B.chainId = 'busy';
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await until('it is of no use', () => said('daemon 1').length);
    assert.ok(said('daemon 1')[0].includes('of no use: too busy'));
    B.chainId = '0x149';
    await until('it is of use again', () => said('of use again').length);
    assert.equal(inUse(), 0);
});
test('a node that does not know eth_chainId is of use', async () => {
    const { A, B } = await twoNodes();
    B.chainId = undefined;
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await sleep(200);
    assert.equal(said('of no use').length, 0);
    assert.equal(B.count('eth_chainId'), 1, 'only at the first look');
    await A.down();
    await until('the second takes over', () => inUse() === 1);
});

test('a node whose blocks pay another address is never used', async () => {
    const { A, B } = await twoNodes();
    B.etherbase = '0x' + 'cd'.repeat(20);
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await A.down();
    await sleep(600);
    assert.equal(inUse(), 0);
    assert.ok(said('daemon 1')[0].includes('its blocks pay 0xcdcd'));
    B.etherbase = POOL;
    await until('the second takes over', () => inUse() === 1);
});

test('a node that prepares no work is told to, once', async () => {
    const { A, B } = await twoNodes();
    B.mining = false;
    B.etherbase = '0x' + '00'.repeat(20);
    const { started, said, inUse } = await startPool([A, B]);
    await started();
    await until('it is of use', () => said('daemon 1').length === 2);
    assert.ok(said('daemon 1')[0].includes('no mining work available yet'));
    assert.ok(said('daemon 1')[1].includes('is of use again'));
    assert.equal(B.count('miner_setEtherbase'), 1);
    assert.equal(B.count('miner_start'), 1);
    assert.equal(A.count('miner_start'), 0);
    await A.down();
    await until('the second takes over', () => inUse() === 1);
});
test('a node that prepares no work and has no miner API is not told again and again', async () => {
    const { A, B } = await twoNodes();
    Object.assign(B, { mining: false, minerApi: false });
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    await sleep(500);
    assert.equal(inUse(), 0);
    assert.equal(B.count('miner_setEtherbase'), 1);
    assert.equal(said('miner API not exposed').length, 1);
    assert.equal(said('daemon 1').length, 1);
});

test('a node that could not be told to prepare work is told again when it was started again', async () => {
    const { A, B } = await twoNodes();
    Object.assign(B, { mining: false, minerApi: false });
    const { started, said } = await startPool([A, B]);
    await started();
    await until('it is told', () => said('miner API not exposed').length);
    await B.down();
    await until('it is gone', () => said('ECONNREFUSED').length);
    B.minerApi = true;
    await B.up();
    await until('it is of use', () =>
        said('daemon 1').some((line) => line.includes('of use again'))
    );
    assert.equal(B.count('miner_start'), 1);
    assert.equal(A.count('miner_start'), 0);
});

test('start: without the first', async () => {
    const { A, B } = await twoNodes();
    await A.down();
    const { started, inUse, work } = await startPool([A, B]);
    await started();
    assert.equal(inUse(), 1);
    assert.equal(work().headerHash, B.header);
});
test('start: the first is gone after the first look: the pool starts with the second, however long that takes', async () => {
    const { A, B } = await twoNodes();
    const { look } = times;
    times.look = 2500; // the third bad look comes after the five tries of one node
    open.push(() => (times.look = look));
    A.hold = async (method) => {
        if (method === 'eth_getWork' && A.count(method) > 1) void A.down();
    };
    const { running, inUse, work, said } = await startPool([A, B]);
    await until('the pool starts', running, 12000);
    assert.equal(inUse(), 1);
    assert.equal(work().headerHash, B.header);
    assert.equal(said('Could not get work').length, 1);
});
test('start: the first has no work any more, and hangs when it is told to make some: the pool starts with the second, soon', async () => {
    times.block = 60000;
    // the first look at it has to end well, also on a busy machine
    times.lookAnswer = 5000;
    open.push(() => Object.assign(times, { block: 400, lookAnswer: 150 }));
    const { A, B } = await twoNodes();
    A.hold = (method) => {
        // the last question of the first look at it, which ends well; the
        // next looks are short
        if (method === 'eth_coinbase') {
            A.mining = false;
            times.lookAnswer = 150;
        }
        if (method === 'miner_setEtherbase') return new Promise(() => {});
        return undefined;
    };
    const { started, inUse, said } = await startPool([A, B]);
    await started();
    assert.ok(A.count('miner_setEtherbase') >= 1, 'it was told');
    assert.equal(said('Working with daemon 0').length, 1);
    assert.equal(inUse(), 1);
});
test('start: without both; the pool starts when one is there', async () => {
    const { A, B } = await twoNodes();
    await A.down();
    await B.down();
    const { running, started, inUse } = await startPool([A, B]);
    await sleep(400);
    assert.equal(running(), false);
    await B.up();
    await started();
    assert.equal(inUse(), 1);
});

test('a pool that is stopped before it has started asks no more', async () => {
    const { A } = await twoNodes();
    Object.assign(A, { mining: false, minerApi: false });
    const { pool } = await startPool([A]);
    await until('it is told', () => A.count('miner_setEtherbase'));
    pool.stop();
    await sleep(1200); // it would have come after a second
    assert.equal(A.count('eth_getWork'), 1);
});
test('a pool that is stopped while it waits for its first work starts nothing', async () => {
    const { A } = await twoNodes();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    A.hold = () => held;
    const { pool, running } = await startPool([A]);
    await until('the question', () => A.calls.length);
    pool.stop();
    release();
    await sleep(200);
    assert.equal(running(), false);
    assert.deepEqual(A.calls, ['eth_getWork']);
});

test('work that the first gives after the move is dropped', async () => {
    times.answer = 5000; // the question of the pool waits through the move
    open.push(() => (times.answer = 400));
    const { A, B } = await twoNodes();
    const p = await startPool([A, B], 60000); // it does not ask by itself
    await p.started();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    A.hold = () => held;
    // what comes back to the pool for this question, before it decides
    let answer: any;
    let isNew: boolean | undefined;
    const { cmd } = p.pool.daemon;
    p.pool.daemon.cmd = (...args: any[]) => {
        p.pool.daemon.cmd = cmd; // the next questions as usual
        const done = args[2];
        args[2] = (result: any) => done((answer = result));
        return cmd(...args);
    };
    p.pool.pollWork((itIs: boolean) => (isNew = itIs));
    await until('the second takes over', () => p.inUse() === 1);
    await until('its work', () => p.work().headerHash === B.header);
    const given: string[] = [];
    p.pool.on('newWork', ({ headerHash }: any) => given.push(headerHash));
    A.height += 1; // new work, from a node that is of no use any more
    A.etherbase = '0x' + 'cd'.repeat(20);
    const before = new Set(A.made);
    release();
    await until('the late answer', () => isNew !== undefined);
    assert.equal(answer.error, undefined, 'an answer, in time');
    const [header] = answer.response;
    assert.ok(A.made.has(header) && !before.has(header), 'with new work');
    assert.equal(isNew, false);
    assert.equal(given.includes(header), false, 'which was not given out');
    assert.equal(p.work().headerHash, B.header);
});
test('the same, and the first is in use again by then', async () => {
    const { A, B } = await twoNodes();
    Object.assign(times, { look: 300, answer: 5000 });
    open.push(() => Object.assign(times, { look: 60, answer: 400 }));
    const p = await startPool([A, B], 60000); // it does not ask by itself
    await p.started();
    // the next question after the last one of a look is the pool's
    const looks = A.count('eth_coinbase');
    await until('a look', () => A.count('eth_coinbase') > looks);
    let release = () => {};
    A.hold = () =>
        new Promise<void>((resolve) => {
            A.hold = undefined;
            release = resolve;
        });
    let isNew: boolean | undefined;
    p.pool.pollWork((itIs: boolean) => (isNew = itIs));
    await until('the question', () => !A.hold);
    A.workItems = 0;
    await until('the second takes over', () => p.inUse() === 1);
    A.workItems = 4;
    B.workItems = 0;
    await until('the first again', () => p.inUse() === 0);
    assert.equal(isNew, undefined);
    A.once = ['ee', '00', 'ff'].map((byte) => '0x' + byte.repeat(32));
    release();
    await until('the late answer', () => isNew !== undefined);
    assert.equal(isNew, false);
    assert.equal(p.work().headerHash, A.header);
});
test('back at the first, whose first answer is no work: then its work is taken, also when it is the same as before', async () => {
    const { A, B } = await twoNodes();
    const p = await startPool([A, B], 60000); // it does not ask by itself
    await p.started();
    const { headerHash } = p.work();
    await A.down();
    await until(
        'the work of the second',
        () => p.work().headerHash === B.header
    );
    const back = new Promise<void>((resolve) =>
        p.pool.daemon.prependListener('moved', () => {
            A.once = []; // the next answer is for the pool
            resolve();
        })
    );
    await A.up();
    await within('the move back', back);
    await until('the answer', () => p.said('an unusable response').length);
    assert.equal(p.work().headerHash, B.header);
    p.pool.pollWork();
    await until('its work', () => p.work().headerHash === headerHash);
});

test('one node: no looks, and a block is reported', async () => {
    const { A } = await twoNodes();
    const { started, solve, shares } = await startPool([A]);
    await started();
    await sleep(300);
    assert.deepEqual(
        [...new Set(A.calls)],
        [
            'eth_getWork',
            'eth_chainId',
            'net_peerCount',
            'eth_getBlockByNumber',
            'web3_clientVersion',
            'eth_coinbase'
        ]
    );
    assert.equal(A.count('eth_coinbase'), 1, 'for the banner');
    assert.equal((await solve()).accepted, true);
    assert.deepEqual(shares, [{ height: 1000, accepted: true }]);
});
