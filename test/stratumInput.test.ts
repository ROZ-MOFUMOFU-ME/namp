import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { Server } from '../src/stratum.ts';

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

async function startServer(port: number, authorizeFn?: any) {
    const seen = {
        clients: [] as any[],
        subscriptions: 0,
        submits: [] as any[],
        malformed: [] as string[]
    };
    const server: any = new Server(
        {
            ports: { [port]: { diff: 8 } },
            coin: { name: 'input', symbol: 'INP', algorithm: 'sha256' },
            banning: { enabled: false },
            connectionTimeout: 600,
            jobRebroadcastTimeout: 55
        },
        authorizeFn ??
            ((_ip: any, _port: any, _worker: any, _pass: any, cb: any) =>
                cb({ error: null, authorized: true, disconnect: false }))
    );
    cleanup.push(() => server.stop());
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
    const port = 4800 + (process.pid % 100);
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

test('a usual login still reads the password options', async () => {
    const port = 4900 + (process.pid % 100);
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
});

test('a handler that throws costs its own connection, not the process', async () => {
    const port = 5000 + (process.pid % 100);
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
