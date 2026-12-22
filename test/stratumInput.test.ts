import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import {
    Server,
    boundMinerDifficulty,
    difficultyOfTarget
} from '../src/stratum.ts';
import { freePort } from './helpers/freePort.ts';

/*
 * What the Bitcoin-style stratum server does with requests no real miner
 * sends. Each of these used to throw inside the socket handler, which ends
 * the pool process and drops every miner on it; the master respawns it, so
 * one line per respawn kept a pool down. They now get an error reply, and
 * whatever a handler still cannot take costs only the sender's connection.
 */

const HOST = '127.0.0.1';
const INVALID = [20, 'invalid params', null];

const cleanup: Array<() => void> = [];
after(() => cleanup.forEach((fn) => fn()));

function rawClient(port: number) {
    const socket = net.connect(port, HOST);
    socket.setEncoding('utf8');
    let buffer = '';
    const replies: any[] = [];
    socket.on('data', (chunk: string) => {
        buffer += chunk;
        let i: number;
        while ((i = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, i);
            buffer = buffer.slice(i + 1);
            if (line.trim()) replies.push(JSON.parse(line));
        }
    });
    cleanup.push(() => socket.destroy());
    return {
        socket,
        replies,
        connected: () =>
            new Promise<void>((resolve, reject) => {
                socket.once('connect', resolve);
                socket.once('error', reject);
            }),
        /** Resolves true when the server closes the socket, false after 5 s. */
        closed: () =>
            new Promise<boolean>((resolve) => {
                socket.once('close', () => resolve(true));
                setTimeout(() => resolve(false), 5000);
            }),
        send: (msg: any) => socket.write(JSON.stringify(msg) + '\n'),
        waitFor: async (id: number, timeoutMs = 3000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const hit = replies.find((r) => r.id === id);
                if (hit) return hit;
                await new Promise((r) => setTimeout(r, 20));
            }
            throw new Error(`no reply for id ${id}`);
        }
    };
}

async function startServer(
    port: number,
    authorizeFn?: any,
    banning: any = { enabled: false }
) {
    const seen = {
        server: undefined as any,
        clients: [] as any[],
        subscriptions: 0,
        submits: [] as any[],
        malformed: [] as string[]
    };
    const server: any = new Server(
        {
            ports: { [port]: { diff: 8 } },
            coin: { name: 'input', symbol: 'INP', algorithm: 'sha256' },
            banning,
            connectionTimeout: 600,
            jobRebroadcastTimeout: 55
        },
        authorizeFn ??
            ((_ip: any, _port: any, _worker: any, _pass: any, cb: any) =>
                cb({ error: null, authorized: true, disconnect: false }))
    );
    cleanup.push(() => server.stop());
    seen.server = server;
    server.on('client.connected', (client: any) => {
        seen.clients.push(client);
        client.on('subscription', (_params: any, cb: any) => {
            seen.subscriptions++;
            cb(null, '00000001', 4);
        });
        client.on('submit', (params: any, cb: any) => {
            seen.submits.push(params);
            cb(null, true);
        });
        client.on('malformedMessage', (line: string) =>
            seen.malformed.push(line)
        );
    });
    await new Promise<void>((resolve, reject) => {
        server.once('started', resolve);
        setTimeout(() => reject(new Error('stratum did not start')), 5000);
    });
    return seen;
}

test('requests no miner sends get an error reply, and the miner stays connected', async () => {
    const port = await freePort();
    const seen = await startServer(port);

    const c = rawClient(port);
    await c.connected();
    // One connection throughout: a throw anywhere below would drop it and
    // every later request would go unanswered.
    c.send({ id: 1, method: 'mining.authorize' });
    assert.deepEqual((await c.waitFor(1)).error, INVALID, 'no params');
    c.send({ id: 2, method: 'mining.authorize', params: [7, 'x'] });
    assert.deepEqual((await c.waitFor(2)).error, INVALID, 'login a number');
    c.send({ id: 3, method: 'mining.subscribe', params: [1] });
    const sub = await c.waitFor(3);
    assert.equal(sub.error, null, 'a user agent that is not a string');
    assert.equal(sub.result[1], '00000001');
    c.send({ id: 4, method: 'mining.suggest_target' });
    assert.deepEqual((await c.waitFor(4)).error, INVALID, 'no target');
    c.send({ id: 5, method: 'mining.suggest_target', params: [5] });
    assert.deepEqual((await c.waitFor(5)).error, INVALID, 'target a number');
    c.send({ id: 6, method: 'mining.authorize', params: ['wallet.rig'] });
    assert.equal((await c.waitFor(6)).result, true, 'no password');
    c.send({ id: 7, method: 'mining.authorize', params: ['wallet.rig', 123] });
    assert.equal((await c.waitFor(7)).result, true, 'password a number');
    c.send({ id: 8, method: 'mining.submit', params: ['wallet.rig', 'job'] });
    assert.deepEqual((await c.waitFor(8)).error, INVALID, 'two params');
    c.send({
        id: 9,
        method: 'mining.submit',
        params: ['wallet.rig', 'job', '00000000', '5f5e1000', 123]
    });
    assert.deepEqual((await c.waitFor(9)).error, INVALID, 'nonce a number');
    c.send({ id: 10, method: 'mining.submit', params: { nonce: '1' } });
    assert.deepEqual((await c.waitFor(10)).error, INVALID, 'params an object');
    assert.equal(seen.submits.length, 0, 'none of them reached the pool');

    // The same connection still mines.
    c.send({
        id: 11,
        method: 'mining.submit',
        params: ['wallet.rig', 'job', '00000000', '5F5E1000', 'ABCDEF01']
    });
    const ok = await c.waitFor(11);
    assert.equal(ok.result, true);
    assert.equal(seen.submits.length, 1);
    assert.equal(seen.submits[0].nTime, '5f5e1000');
    assert.equal(seen.submits[0].nonce, 'abcdef01');
    assert.equal(seen.malformed.length, 0);
});

test('a share has one spelling', async () => {
    const port = await freePort();
    const seen = await startServer(port);

    const c = rawClient(port);
    await c.connected();
    c.send({ id: 1, method: 'mining.subscribe', params: [] });
    assert.equal((await c.waitFor(1)).error, null);
    c.send({ id: 2, method: 'mining.authorize', params: ['wallet.rig', 'x'] });
    assert.equal((await c.waitFor(2)).result, true);

    // The duplicate check compares text, the hash is made from the bytes:
    // each of these is the same hash as the plain spelling, so each must
    // reach the check as the same text, or not at all.
    const submit = (id: number, en2: string, nTime: string, nonce: string) =>
        c.send({
            id,
            method: 'mining.submit',
            params: ['wallet.rig', 'job', en2, nTime, nonce]
        });
    submit(3, '00abcdef', '5f5e1000', 'abcdef01');
    submit(4, '00ABCDEF', '5F5E1000', 'ABCDEF01');
    submit(5, '00aBcDeF', '5f5e1000', 'abcdef01');
    for (const id of [3, 4, 5])
        assert.equal((await c.waitFor(id)).result, true, String(id));
    const spellings = seen.submits.map(
        (s) => s.extraNonce2 + s.nTime + s.nonce
    );
    assert.deepEqual(spellings, Array(3).fill('00abcdef5f5e1000abcdef01'));

    // Buffer.from(text, 'hex') stops at the first character that is not hex.
    const odd: Array<[string, string, string]> = [
        ['00abcdzz', '5f5e1000', 'abcdef01'],
        ['00abcde ', '5f5e1000', 'abcdef01'],
        ['0xabcdef', '5f5e1000', 'abcdef01'],
        ['', '5f5e1000', 'abcdef01'],
        ['00abcdef', '5f5e10zz', 'abcdef01'],
        ['00abcdef', '5f5e1000', 'abcdef0g'],
        ['00abcdef', '5f5e1000', 'abcdef01\n']
    ];
    for (const [i, [en2, nTime, nonce]] of odd.entries()) {
        submit(10 + i, en2, nTime, nonce);
        const reply = await c.waitFor(10 + i);
        assert.deepEqual(reply.error, INVALID, JSON.stringify(odd[i]));
    }
    assert.equal(seen.submits.length, 3, 'none of them reached the pool');
});

test('a share goes to a name that has logged in', async () => {
    const port = await freePort();
    let answerSlow = () => {};
    const seen = await startServer(
        port,
        (_ip: any, _port: any, worker: string, _pass: any, cb: any) => {
            const answer = () =>
                cb({ error: null, authorized: worker !== 'nobody' });
            if (worker === 'slow') answerSlow = answer;
            else answer();
        },
        {
            enabled: true,
            time: 600,
            invalidPercent: 50,
            checkThreshold: 4,
            purgeInterval: 300
        }
    );
    const c = rawClient(port);
    await c.connected();
    let id = 0;
    const ask = async (method: string, params: any[]) => {
        c.send({ id: ++id, method, params });
        const { result, error } = await c.waitFor(id);
        return result ?? error?.[1];
    };
    const login = (name: string) => ask('mining.authorize', [name, 'x']);
    const submit = (name: string) =>
        ask('mining.submit', [name, 'job', '00000000', '5f5e1000', 'abcdef01']);
    const booked = () => seen.submits.splice(0).map((s) => s.name);
    const refused = 'unauthorized worker';

    await ask('mining.subscribe', []);
    assert.equal(await submit('wallet.a'), refused);
    assert.equal(await login('wallet.a'), true);
    // one login: the share is its own, whatever name it has
    for (const name of ['wallet.a', 'someone else', ''])
        assert.equal(await submit(name), true);
    assert.deepEqual(booked(), ['wallet.a', 'wallet.a', 'wallet.a']);

    // several (a proxy): only names that have logged in, and one that is
    // refused takes nothing from the others, and brings them no ban
    assert.equal(await login('wallet.b'), true);
    assert.equal(await login('nobody'), false);
    assert.equal(await submit('wallet.a'), true);
    c.send({ id: 1001, method: 'mining.authorize', params: ['slow', 'x'] });
    for (const name of ['nobody', 'slow', 'someone else', ''])
        assert.equal(await submit(name), refused);
    answerSlow();
    assert.equal((await c.waitFor(1001)).result, true);
    for (const name of ['wallet.a', 'wallet.b', 'slow'])
        assert.equal(await submit(name), true);
    // logs in once more: it goes on mining until the answer
    c.send({ id: 1002, method: 'mining.authorize', params: ['slow', 'x'] });
    assert.equal(await submit('slow'), true);
    assert.deepEqual(booked(), [
        'wallet.a',
        'wallet.a',
        'wallet.b',
        'slow',
        'slow'
    ]);

    // a miner that does not wait for the answer to its login gets no ban, and
    // one whose only login was refused still does
    const share = ['slow', 'job', '00000000', '5f5e1000', 'abcdef01'];
    for (const [name, shares] of [
        ['slow', 6],
        ['nobody', 4]
    ] as const) {
        const other = rawClient(port);
        await other.connected();
        other.send({ id: 1, method: 'mining.subscribe', params: [] });
        other.send({ id: 2, method: 'mining.authorize', params: [name, 'x'] });
        for (let i = 0; i < shares; i++) {
            other.send({ id: 10 + i, method: 'mining.submit', params: share });
            const { error } = await other.waitFor(10 + i);
            assert.equal(error[1], refused);
        }
        if (name === 'nobody') {
            assert.ok(other.socket.destroyed || (await other.closed()));
            continue;
        }
        answerSlow();
        assert.equal((await other.waitFor(2)).result, true);
        other.send({ id: 3, method: 'mining.submit', params: share });
        assert.equal((await other.waitFor(3)).result, true);
        assert.deepEqual(booked(), ['slow']);
    }

    // the switch to another coin takes all the logins along
    const next = await startServer(await freePort());
    next.server.manuallyAddStratumClient(seen.clients[0]);
    const [moved]: any[] = Object.values(next.server.getStratumClients());
    assert.deepEqual(
        [...moved.logins.keys()],
        ['wallet.a', 'wallet.b', 'nobody', 'slow']
    );
});

test('a connection has a limited number of names', async () => {
    const port = await freePort();
    const seen = await startServer(port);
    const c = rawClient(port);
    await c.connected();
    for (let i = 0; i < 1000; i += 100) {
        for (let n = i; n < i + 100; n++)
            c.send({
                method: 'mining.authorize',
                params: [`wallet.${n}`, 'x']
            });
        c.send({ id: 10 + i, method: 'mining.subscribe', params: [] });
        await c.waitFor(10 + i);
    }
    c.send({ id: 1, method: 'mining.authorize', params: ['one more', 'x'] });
    assert.equal((await c.waitFor(1)).result, false);
    c.send({ id: 2, method: 'mining.authorize', params: ['wallet.0', 'x'] });
    assert.equal((await c.waitFor(2)).result, true);
    assert.equal(seen.clients[0].logins.size, 1000);
});

test('the difficulty before a change counts for a minute after the first job of the new one', async (t) => {
    const port = await freePort();
    const seen = await startServer(port);
    const c = rawClient(port);
    await c.connected();
    c.send({ id: 1, method: 'mining.subscribe', params: [] });
    c.send({ id: 2, method: 'mining.authorize', params: ['wallet', 'x'] });
    assert.equal((await c.waitFor(2)).result, true);
    const client = seen.clients[0];
    const now = Date.now;
    let ahead = 0;
    t.mock.method(Date, 'now', () => now() + ahead * 1000);
    let id = 10;
    const previous = async (seconds: number) => {
        ahead += seconds;
        c.send({
            id: ++id,
            method: 'mining.submit',
            params: ['wallet', 'job', '00000000', '5f5e1000', 'abcdef01']
        });
        assert.equal((await c.waitFor(id)).result, true);
        return client.previousDifficulty;
    };
    client.sendDifficulty(8);
    client.sendMiningJob(['a'], null);
    client.sendDifficulty(16);
    // the miner takes a new difficulty with the next job
    assert.equal(await previous(120), 8);
    client.sendMiningJob(['b'], null);
    assert.equal(await previous(55), 8);
    client.sendMiningJob(['c'], null);
    assert.equal(await previous(10), undefined);
    client.sendDifficulty(32);
    client.sendMiningJob(['d'], null);
    assert.equal(await previous(55), 16);
    assert.equal(await previous(10), undefined);
});

test('a ban lasts as long as it is set to', async () => {
    const port = await freePort();
    const { server } = await startServer(port, undefined, {
        enabled: true,
        time: 1,
        invalidPercent: 50,
        checkThreshold: 50,
        purgeInterval: 0.05
    });
    server.addBannedIP(HOST);
    await new Promise((r) => setTimeout(r, 300));
    const early = rawClient(port);
    await early.connected();
    assert.equal(await early.closed(), true, 'after a third of it');
    await new Promise((r) => setTimeout(r, 900));
    const late = rawClient(port);
    await late.connected();
    late.send({ id: 1, method: 'mining.subscribe', params: [] });
    assert.equal((await late.waitFor(1)).error, null, 'when it is over');
});

test('a usual login still reads the password options', async () => {
    const port = await freePort();
    const seen = await startServer(port);

    const c = rawClient(port);
    await c.connected();
    c.send({ id: 1, method: 'mining.subscribe', params: ['cpuminer/2.5.1'] });
    assert.equal((await c.waitFor(1)).error, null);
    c.send({
        id: 2,
        method: 'mining.authorize',
        params: ['wallet.rig', 'd=64']
    });
    assert.equal((await c.waitFor(2)).result, true);
    assert.equal(seen.clients[0].workerName, 'wallet.rig');
    assert.equal(seen.clients[0].initialDifficulty, 64);

    // d= and md= are the miner's own choice: bounded by the port (diff 8).
    const low = rawClient(port);
    await low.connected();
    low.send({ id: 1, method: 'mining.subscribe', params: ['cpuminer/2.5.1'] });
    assert.equal((await low.waitFor(1)).error, null);
    low.send({
        id: 2,
        method: 'mining.authorize',
        params: ['wallet.low', 'd=1,md=2']
    });
    assert.equal((await low.waitFor(2)).result, true);
    assert.equal(seen.clients[1].initialDifficulty, 8);
    assert.equal(seen.clients[1].minimumDifficulty, 8);
});

test('a difficulty the miner picks never goes below its port', () => {
    const fixed = { diff: 8 };
    const ranged = { diff: 16, varDiff: { minDiff: 8, maxDiff: 64 } };
    assert.equal(boundMinerDifficulty(1, fixed), 8);
    assert.equal(boundMinerDifficulty(1e6, fixed), 1e6);
    assert.equal(boundMinerDifficulty(0.0001, ranged), 8);
    assert.equal(boundMinerDifficulty(1000, ranged), 64);
    assert.equal(boundMinerDifficulty(32, ranged), 32);
    for (const bad of [0, -1, NaN, Infinity, 'x', undefined, null])
        assert.equal(boundMinerDifficulty(bad, fixed), null, String(bad));
    assert.equal(boundMinerDifficulty(32, {}), null, 'no bound known');

    // mining.suggest_target: diff1 × the algorithm's multiplier ÷ target.
    const DIFF1 =
        0x00000000ffff0000000000000000000000000000000000000000000000000000n;
    const hex = (n: bigint) => n.toString(16).padStart(64, '0');
    assert.equal(difficultyOfTarget(hex(DIFF1), 'sha256'), 1);
    assert.equal(difficultyOfTarget(hex(DIFF1 * 2n), 'sha256'), 0.5);
    assert.equal(difficultyOfTarget(hex(DIFF1), 'scrypt'), 65536);
    assert.ok(
        difficultyOfTarget('f'.repeat(64), 'sha256')! < 1e-9,
        'the loosest target is a tiny difficulty, which the port bound stops'
    );
    for (const bad of ['', '0'.repeat(64), 'f'.repeat(65), 'xyz', 5, undefined])
        assert.equal(difficultyOfTarget(bad, 'sha256'), null, String(bad));
});

test('a handler that throws costs its own connection, not the process', async () => {
    const port = await freePort();
    // Stands in for any bug behind a message: an authorizer that throws.
    const seen = await startServer(
        port,
        (_ip: any, _port: any, worker: any, _pass: any, cb: any) => {
            if (worker === 'boom') throw new Error('authorizer bug');
            cb({ error: null, authorized: true, disconnect: false });
        }
    );

    const peer = rawClient(port);
    await peer.connected();
    const closed = peer.closed();
    peer.send({ id: 1, method: 'mining.authorize', params: ['boom', 'x'] });
    assert.equal(await closed, true, 'the connection that hit it is dropped');
    assert.equal(seen.malformed.length, 1);

    // Nothing after the bad line is read: the subscribe in the same packet
    // never reaches the pool.
    const late = rawClient(port);
    await late.connected();
    const lateClosed = late.closed();
    late.socket.write(
        'not json\n' +
            JSON.stringify({ id: 1, method: 'mining.subscribe', params: [] }) +
            '\n'
    );
    assert.equal(await lateClosed, true);
    assert.equal(seen.subscriptions, 0);

    const miner = rawClient(port);
    await miner.connected();
    miner.send({ id: 1, method: 'mining.subscribe', params: [] });
    assert.equal((await miner.waitFor(1)).error, null, 'still serving');
    miner.send({ id: 2, method: 'mining.authorize', params: ['wallet', 'x'] });
    assert.equal((await miner.waitFor(2)).result, true);
});
