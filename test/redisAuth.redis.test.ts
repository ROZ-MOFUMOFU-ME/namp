import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createClient } from 'redis';

import { createRedisClient } from '../src/redisUtil.ts';

/*
 * redis.password. node-redis logs in with `HELLO 3 AUTH default <password>`,
 * which a Redis without a password accepts as well, so a running pool can be
 * given the password before the server gets it; the open connections stay
 * logged in when the server gets it, and new ones use it. The same works
 * through Sentinel when the Redis hosts and the Sentinels all have
 * passwords.
 *
 * Starts its own redis-server processes and skips itself when no
 * redis-server binary is installed.
 */

const PASS = 'namp-auth-test-redis';
const SENTINEL_PASS = 'namp-auth-test-sentinel';
const NAME = 'nampauth';
const PRIVATE = '127.0.0.2';
const PUBLIC = '127.0.0.1';
const hasRedis = spawnSync('redis-server', ['--version']).status === 0;
// CI installs redis-server for these tests: there they must not pass by
// skipping.
if (!hasRedis && process.env.CI) {
    throw new Error(
        'no redis-server installed; CI installs it for these tests'
    );
}
const skip = !hasRedis && 'no redis-server installed';

const procs: ChildProcess[] = [];
let dir = '';
let openPort = 0; // no password
let lockedPort = 0; // requirepass
let masterPort = 0;
let replicaPort = 0;
const sentinelPorts: number[] = [];

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, PUBLIC, () => {
            const port = (server.address() as net.AddressInfo).port;
            server.close(() => resolve(port));
        });
    });
}

function startServer(name: string, lines: string[], sentinel = false) {
    const conf = path.join(dir, name + '.conf');
    fs.writeFileSync(conf, lines.join('\n') + '\n');
    const args = sentinel ? [conf, '--sentinel'] : [conf];
    procs.push(spawn('redis-server', args, { stdio: 'ignore' }));
}

function serverLines(port: number) {
    return [
        `port ${port}`,
        `bind ${PUBLIC} ${PRIVATE}`,
        'protected-mode no',
        'save ""',
        'appendonly no',
        `dir ${dir}`
    ];
}

/** A plain node-redis client of its own, for looking at a server. */
async function plain(port: number, password?: string) {
    const client = createClient({
        socket: { host: PUBLIC, port, reconnectStrategy: false },
        ...(password ? { password } : {})
    });
    client.on('error', () => {});
    await client.connect();
    return client;
}

/** fn with a fresh plain client, closed afterwards. */
async function withPlain<T>(
    port: number,
    password: string | undefined,
    fn: (client: Awaited<ReturnType<typeof plain>>) => Promise<T>
) {
    const client = await plain(port, password);
    try {
        return await fn(client);
    } finally {
        client.destroy();
    }
}

async function waitFor<T>(
    what: string,
    check: () => Promise<T | undefined | false>,
    timeoutMs = 20000
): Promise<T> {
    const until = Date.now() + timeoutMs;
    let lastErr: unknown;
    while (Date.now() < until) {
        try {
            const value = await check();
            if (value) return value;
        } catch (err) {
            lastErr = err;
        }
        await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`timed out waiting for ${what}: ${String(lastErr)}`);
}

function ready(port: number, password?: string) {
    return waitFor(`redis on ${port}`, () =>
        withPlain(port, password, async (c) => (await c.ping()) === 'PONG')
    );
}

before(async () => {
    if (!hasRedis) return;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'namp-auth-'));
    openPort = await freePort();
    lockedPort = await freePort();
    masterPort = await freePort();
    replicaPort = await freePort();
    for (let i = 0; i < 2; i++) sentinelPorts.push(await freePort());
    startServer('open', serverLines(openPort));
    startServer('locked', [...serverLines(lockedPort), `requirepass ${PASS}`]);
    // A master and its replica as the Redis hosts run them under Sentinel:
    // both have the password and log in to each other with it.
    const pair = [
        `requirepass ${PASS}`,
        `masterauth ${PASS}`,
        `replica-announce-ip ${PRIVATE}`
    ];
    startServer('master', [...serverLines(masterPort), ...pair]);
    startServer('replica', [
        ...serverLines(replicaPort),
        ...pair,
        `replicaof ${PRIVATE} ${masterPort}`
    ]);
    await ready(openPort);
    for (const port of [lockedPort, masterPort, replicaPort]) {
        await ready(port, PASS);
    }
    for (const port of sentinelPorts) {
        startServer(
            'sentinel-' + port,
            [
                `port ${port}`,
                `bind ${PUBLIC}`,
                'protected-mode no',
                `dir ${dir}`,
                `requirepass ${SENTINEL_PASS}`,
                `sentinel sentinel-pass ${SENTINEL_PASS}`,
                `sentinel monitor ${NAME} ${PRIVATE} ${masterPort} 2`,
                `sentinel auth-pass ${NAME} ${PASS}`,
                `sentinel down-after-milliseconds ${NAME} 1000`,
                `sentinel failover-timeout ${NAME} 5000`
            ],
            true
        );
    }
    for (const port of sentinelPorts) {
        await waitFor(`sentinel ${port} to see the replica and its peer`, () =>
            withPlain(port, SENTINEL_PASS, async (c) => {
                const replicas: any = await c.sendCommand([
                    'SENTINEL',
                    'REPLICAS',
                    NAME
                ]);
                const peers: any = await c.sendCommand([
                    'SENTINEL',
                    'SENTINELS',
                    NAME
                ]);
                return replicas.length === 1 && peers.length === 1;
            })
        );
    }
});

after(() => {
    for (const proc of procs) proc.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test(
    'a password logs in whether or not the server has one yet',
    { skip },
    async () => {
        for (const port of [openPort, lockedPort]) {
            const client: any = createRedisClient({
                host: PUBLIC,
                port,
                password: PASS
            });
            try {
                assert.equal(await client.ping(), 'PONG');
            } finally {
                client.destroy();
            }
        }
    }
);

test(
    'a connected pool keeps working while the server gets its password',
    { skip },
    async () => {
        const port = await freePort();
        startServer('switch', serverLines(port));
        await ready(port);
        const client: any = createRedisClient({
            host: PUBLIC,
            port,
            password: PASS
        });
        const admin = await plain(port);
        try {
            await client.set('nampauth:k1', 'v1');
            await admin.sendCommand(['CONFIG', 'SET', 'requirepass', PASS]);
            // The open connection stays logged in.
            assert.equal(await client.get('nampauth:k1'), 'v1');
            // A new connection logs in with the password.
            const id: any = await client.sendCommand(['CLIENT', 'ID']);
            await admin.sendCommand(['CLIENT', 'KILL', 'ID', String(id)]);
            await waitFor(
                'the client to come back',
                async () => (await client.get('nampauth:k1')) === 'v1'
            );
            // Anyone without it is now turned away.
            await assert.rejects(plain(port), /NOAUTH/);
        } finally {
            client.destroy();
            admin.destroy();
        }
    }
);

test(
    'follows a failover when Redis and the Sentinels have passwords',
    { skip, timeout: 60000 },
    async () => {
        const client: any = createRedisClient(
            {
                host: 'unused',
                port: 0,
                password: PASS,
                sentinel: {
                    name: NAME,
                    nodes: sentinelPorts.map((port) => ({
                        host: PUBLIC,
                        port
                    })),
                    addressMap: { [PRIVATE]: PUBLIC },
                    password: SENTINEL_PASS
                }
            },
            () => {}
        );
        try {
            await client.set('nampauth:s1', 'v1');
            await withPlain(sentinelPorts[0], SENTINEL_PASS, (s) =>
                s.sendCommand(['SENTINEL', 'FAILOVER', NAME])
            );
            // Sentinel drops the clients of the promoted replica, so look at
            // it through a fresh connection each time.
            await waitFor('the replica to become master', () =>
                withPlain(replicaPort, PASS, async (r) => {
                    const role: any = await r.sendCommand(['ROLE']);
                    return role[0] === 'master';
                })
            );
            await waitFor('a write on the new master', async () => {
                await client.set('nampauth:s2', 'v2');
                return withPlain(
                    replicaPort,
                    PASS,
                    async (r) => (await r.get('nampauth:s2')) === 'v2'
                );
            });
        } finally {
            await client.close();
        }
    }
);
