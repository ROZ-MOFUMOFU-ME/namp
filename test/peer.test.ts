import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import Peer from '../src/peer.ts';
import { sha256d } from '../src/util.ts';

/*
 * The pool's p2p link to its daemon (src/peer.ts). Until 2026-12-09 a refused
 * connection ended p2p for good: a daemon restart left the pool without block
 * notices until the pool itself restarted. Now it tries again every
 * p2p.retryMs and reports only the first failure of a run.
 */

const MAGIC = 'fabfb5da';
const HOST = '127.0.0.1';
const RETRY_MS = 100;

const cleanup: Array<() => void> = [];
after(() => cleanup.forEach((fn) => fn()));

function message(command: string, payload = Buffer.alloc(0)): Buffer {
    const cmd = Buffer.alloc(12);
    cmd.write(command);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(payload.length);
    return Buffer.concat([
        Buffer.from(MAGIC, 'hex'),
        cmd,
        length,
        sha256d(payload).subarray(0, 4),
        payload
    ]);
}

/** A daemon's p2p port: 'handshake' answers the pool's version with verack, 'drop' hangs up at once. */
function startDaemon(port: number, mode: 'handshake' | 'drop') {
    const sockets = new Set<net.Socket>();
    let accepted = 0;
    const server = net.createServer((socket) => {
        accepted++;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        if (mode === 'drop') return socket.destroy();
        socket.once('data', () => socket.write(message('verack')));
    });
    const ready = new Promise<void>((resolve) =>
        server.listen(port, HOST, resolve)
    );
    const stop = () =>
        new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
        });
    cleanup.push(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
    });
    return { ready, stop, accepted: () => accepted };
}

/** A port nothing listens on (yet). */
async function freePort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
}

function startPeer(port: number) {
    const events: string[] = [];
    const peer: any = new (Peer as any)({
        testnet: false,
        coin: { peerMagic: MAGIC },
        protocolVersion: 70015,
        p2p: { host: HOST, port, retryMs: RETRY_MS }
    });
    for (const name of [
        'connected',
        'disconnected',
        'connectionFailed',
        'connectionRejected',
        'retrying',
        'socketError'
    ]) {
        peer.on(name, () => events.push(name));
    }
    cleanup.push(() => peer.stop());
    return { peer, events };
}

async function until(check: () => boolean, what: string, ms = 3000) {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline)
            throw new Error('timed out waiting: ' + what);
        await new Promise((r) => setTimeout(r, 10));
    }
}

const count = (events: string[], name: string) =>
    events.filter((e) => e === name).length;

test('a daemon restart: the peer reconnects once the daemon listens again', async () => {
    const port = await freePort();
    let daemon = startDaemon(port, 'handshake');
    await daemon.ready;
    const { events } = startPeer(port);
    await until(() => count(events, 'connected') === 1, 'first handshake');

    // The daemon goes away: the immediate reconnect is refused.
    await daemon.stop();
    await until(() => count(events, 'retrying') === 1, 'retry announced');
    assert.equal(count(events, 'disconnected'), 1);
    assert.equal(count(events, 'connectionFailed'), 1);

    // Several refused tries later, still one report of the run.
    await new Promise((r) => setTimeout(r, RETRY_MS * 4));
    assert.equal(count(events, 'connectionFailed'), 1);
    assert.equal(count(events, 'retrying'), 1);
    assert.equal(count(events, 'connectionRejected'), 0);

    // The daemon is back: the next try completes the handshake.
    daemon = startDaemon(port, 'handshake');
    await daemon.ready;
    await until(() => count(events, 'connected') === 2, 'second handshake');

    // A new run of failures is reported again.
    await daemon.stop();
    await until(() => count(events, 'retrying') === 2, 'second run reported');
    assert.equal(count(events, 'connectionFailed'), 2);
});

test('a daemon that hangs up before the handshake is tried again, reported once', async () => {
    const port = await freePort();
    const daemon = startDaemon(port, 'drop');
    await daemon.ready;
    const { events } = startPeer(port);
    await until(() => daemon.accepted() >= 3, 'three tries');
    assert.equal(count(events, 'connectionRejected'), 1);
    assert.equal(count(events, 'retrying'), 1);
    assert.equal(count(events, 'connected'), 0);
});

test('stop() ends the tries', async () => {
    const port = await freePort();
    const daemon = startDaemon(port, 'drop');
    await daemon.ready;
    const { peer } = startPeer(port);
    await until(() => daemon.accepted() >= 2, 'two tries');
    peer.stop();
    await new Promise((r) => setTimeout(r, RETRY_MS / 2));
    const atStop = daemon.accepted();
    await new Promise((r) => setTimeout(r, RETRY_MS * 4));
    assert.equal(daemon.accepted(), atStop, 'no try after stop()');
});
