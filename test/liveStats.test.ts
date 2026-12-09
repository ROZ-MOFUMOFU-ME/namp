import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import express from 'express';
import compress from 'compression';

import { pushLiveStats, LIVE_STATS_KEEPALIVE } from '../src/website.ts';

/*
 * /api/live_stats is an SSE stream that the website compresses and nginx
 * proxies. compress() holds the bytes of a write until the response is
 * flushed, so the periodic stats pushes reached nobody, and nginx, seeing
 * nothing for 60 s (proxy_read_timeout), closed every stream: browsers
 * reconnected each minute and only ever got the first snapshot (the one
 * write api.ts flushed). Every push now flushes, and a comment line every
 * 30 s keeps an idle stream open between stats updates.
 */

const cleanup: Array<() => void> = [];
after(() => cleanup.forEach((fn) => fn()));

/** An SSE endpoint shaped like api.ts live_stats, behind compress(). */
async function startStream() {
    const connections: Record<string, any> = {};
    const app = express();
    app.use(compress());
    app.get('/live', (req: any, res: any) => {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
        });
        res.write('\n');
        res.flush();
        connections.one = res;
        req.on('close', () => delete connections.one);
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
    );
    cleanup.push(() => server.close());
    return {
        connections,
        port: (server.address() as net.AddressInfo).port
    };
}

/** Open the stream as a browser does (gzip accepted) and collect its text. */
function openStream(port: number) {
    return new Promise<{
        encoding: string | undefined;
        text: () => string;
        close: () => void;
    }>((resolve, reject) => {
        const req = http.get(
            {
                host: '127.0.0.1',
                port,
                path: '/live',
                headers: { 'Accept-Encoding': 'gzip' }
            },
            (res) => {
                let text = '';
                const gunzip = zlib.createGunzip();
                gunzip.on('data', (chunk: Buffer) => {
                    text += chunk.toString();
                });
                gunzip.on('error', () => {});
                res.pipe(gunzip);
                resolve({
                    encoding: res.headers['content-encoding'],
                    text: () => text,
                    close: () => req.destroy()
                });
            }
        );
        req.on('error', reject);
    });
}

async function waitFor(check: () => boolean, ms: number) {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 10));
    return check();
}

test('stats pushes and keep-alives reach a compressed stream at once', async () => {
    const { connections, port } = await startStream();
    const client = await openStream(port);
    cleanup.push(client.close);
    assert.equal(client.encoding, 'gzip', 'the stream is compressed');
    assert.ok(await waitFor(() => 'one' in connections, 2000));

    pushLiveStats(connections, 'data: {"pools":{}}\n\n');
    assert.ok(
        await waitFor(() => client.text().includes('data: {"pools":{}}'), 1000),
        'a stats push arrives without waiting for more bytes'
    );

    pushLiveStats(connections, LIVE_STATS_KEEPALIVE);
    assert.ok(
        await waitFor(() => client.text().includes(': keep-alive'), 1000),
        'the keep-alive comment arrives too'
    );
});

test('an unflushed write stays in the compressor', async () => {
    const { connections, port } = await startStream();
    const client = await openStream(port);
    cleanup.push(client.close);
    assert.ok(await waitFor(() => 'one' in connections, 2000));

    // What the broadcaster used to do.
    connections.one.write('data: {"pools":{}}\n\n');
    assert.equal(
        await waitFor(() => client.text().includes('data:'), 300),
        false,
        'without flush() nothing reaches the client'
    );
});

test('a response without flush() is still written to', () => {
    const writes: string[] = [];
    pushLiveStats(
        { a: { write: (text: string) => writes.push(text) } },
        LIVE_STATS_KEEPALIVE
    );
    assert.deepEqual(writes, [LIVE_STATS_KEEPALIVE]);
});
