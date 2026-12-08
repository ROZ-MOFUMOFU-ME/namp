import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createClient } from 'redis';

import {
    createRedisClient,
    describeRedis,
    mapSentinelAddress,
    redisKey,
    SENTINEL_RETRY_MS
} from '../src/redisUtil.ts';
import {
    PENDING_BLOCKS_SCRIPT,
    readPendingBlocks,
    readShareWindow,
    SHARE_WINDOW_SCRIPT
} from '../src/statsUtil.ts';

/*
 * redis.sentinel: the client asks Sentinel for the master, maps the address
 * Sentinel reports through addressMap, and follows the master through a
 * failover.
 *
 * Starts its own redis-server processes (a master, a replica and Sentinels)
 * and skips itself when no redis-server binary is installed. The Redis
 * servers listen on 127.0.0.1 and 127.0.0.2; Sentinel knows them only as
 * 127.0.0.2 (the "private" address) and the client maps that to 127.0.0.1,
 * so the server-side laddr shows which address the client really used.
 */

const NAME = 'namptest';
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

const procs: ChildProcess[] = [];
let dir = '';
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
    const proc = spawn('redis-server', args, { stdio: 'ignore' });
    procs.push(proc);
    return proc;
}

async function plain(port: number) {
    const client = createClient({ socket: { host: PUBLIC, port } });
    client.on('error', () => {});
    await client.connect();
    return client;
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

async function ping(port: number) {
    return waitFor(`redis on ${port}`, async () => {
        const client = await plain(port);
        try {
            return (await client.ping()) === 'PONG';
        } finally {
            client.destroy();
        }
    });
}

function sentinelLines(port: number) {
    return [
        `port ${port}`,
        `bind ${PUBLIC}`,
        'protected-mode no',
        `dir ${dir}`,
        `sentinel monitor ${NAME} ${PRIVATE} ${masterPort} 2`,
        `sentinel down-after-milliseconds ${NAME} 1000`,
        `sentinel failover-timeout ${NAME} 5000`
    ];
}

function clientConfig(ports: number[]) {
    return {
        host: 'unused',
        port: 0,
        sentinel: {
            name: NAME,
            nodes: ports.map((port) => ({ host: PUBLIC, port })),
            addressMap: { [PRIVATE]: PUBLIC }
        }
    };
}

/** host:port the server sees this connection arrive on. */
async function laddr(client: any) {
    const info: string = await client.sendCommand(false, ['CLIENT', 'INFO']);
    return /laddr=(\S+)/.exec(info)?.[1];
}

before(async () => {
    if (!hasRedis) return;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'namp-sentinel-'));
    masterPort = await freePort();
    replicaPort = await freePort();
    for (let i = 0; i < 3; i++) sentinelPorts.push(await freePort());
    const common = [
        `bind ${PUBLIC} ${PRIVATE}`,
        'protected-mode no',
        'save ""',
        'appendonly no',
        `replica-announce-ip ${PRIVATE}`,
        `dir ${dir}`
    ];
    startServer('master', [`port ${masterPort}`, ...common]);
    startServer('replica', [
        `port ${replicaPort}`,
        ...common,
        `replicaof ${PRIVATE} ${masterPort}`
    ]);
    await ping(masterPort);
    await ping(replicaPort);
    // Two Sentinels now; the third starts in the "keeps asking" test.
    for (const port of sentinelPorts.slice(0, 2)) {
        startServer('sentinel-' + port, sentinelLines(port), true);
    }
    for (const port of sentinelPorts.slice(0, 2)) {
        await waitFor(`sentinel ${port} to see the replica`, async () => {
            const client = await plain(port);
            try {
                const replicas: any = await client.sendCommand([
                    'SENTINEL',
                    'REPLICAS',
                    NAME
                ]);
                return replicas.length === 1;
            } finally {
                client.destroy();
            }
        });
    }
});

after(() => {
    for (const proc of procs) proc.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('addresses from Sentinel are mapped by host, keeping the port', () => {
    const map = { '10.0.0.5': '203.0.113.5', 'fd00::5': '2001:db8::5' };
    assert.deepEqual(mapSentinelAddress('10.0.0.5:6380', map), {
        host: '203.0.113.5',
        port: 6380
    });
    assert.deepEqual(mapSentinelAddress('fd00::5:6379', map), {
        host: '2001:db8::5',
        port: 6379
    });
    assert.equal(mapSentinelAddress('10.0.0.6:6379', map), undefined);
});

test('configs are told apart by Sentinel master, not by host and port', () => {
    const a = clientConfig([26379, 26380]);
    const b = { ...a, sentinel: { ...a.sentinel, name: 'other' } };
    assert.notEqual(redisKey(a), redisKey(b));
    assert.equal(redisKey(a), redisKey(clientConfig([26380, 26379])));
    assert.equal(redisKey({ host: 'h', port: 1 }), 'h:1');
    assert.equal(describeRedis(a), `Sentinel master ${NAME}`);
});

test(
    'the stats scripts run in a MULTI on the Sentinel client',
    { skip: !hasRedis && 'no redis-server installed' },
    async () => {
        const client: any = createRedisClient(
            clientConfig(sentinelPorts.slice(0, 2)),
            () => {}
        );
        try {
            await client.zAdd('namptest:hashrate', [
                { score: 100, value: '4:Alice.rig1:1' },
                { score: 101, value: '-2:Alice.rig1:2' }
            ]);
            await client.sAdd('namptest:blocksPending', 'h1:t1:7:Alice.rig1:1');
            await client.hSet('namptest:blocksPendingConfirms', { h1: '5' });
            const replies = await client
                .multi()
                .zRemRangeByScore('namptest:hashrate', '-inf', '(100')
                .eval(SHARE_WINDOW_SCRIPT, {
                    keys: ['namptest:hashrate'],
                    arguments: ['100']
                })
                .eval(PENDING_BLOCKS_SCRIPT, {
                    keys: [
                        'namptest:blocksPending',
                        'namptest:blocksPendingConfirms'
                    ],
                    arguments: ['200']
                })
                .exec();
            assert.deepEqual(readShareWindow(replies[1]).workers, [
                {
                    name: 'Alice.rig1',
                    shares: 4,
                    invalidshares: 2,
                    diff: -16384
                }
            ]);
            assert.deepEqual(readPendingBlocks(replies[2]), {
                blocks: ['h1:t1:7:Alice.rig1:1'],
                confirms: { h1: '5' }
            });
        } finally {
            await client.del([
                'namptest:hashrate',
                'namptest:blocksPending',
                'namptest:blocksPendingConfirms'
            ]);
            await client.close();
        }
    }
);

test(
    'follows the master through a failover',
    { skip: !hasRedis && 'no redis-server installed' },
    async () => {
        const errors: unknown[] = [];
        const client: any = createRedisClient(
            clientConfig(sentinelPorts.slice(0, 2)),
            (err) => errors.push(err)
        );
        try {
            // Issued before the first connect finishes: waits for it.
            await client.set('namptest:k1', 'v1');
            assert.equal(
                await laddr(client),
                `${PUBLIC}:${masterPort}`,
                'the client should use the mapped (public) address'
            );

            const sentinel = await plain(sentinelPorts[0]);
            try {
                await sentinel.sendCommand(['SENTINEL', 'FAILOVER', NAME]);
            } finally {
                sentinel.destroy();
            }
            const promoted = await plain(replicaPort);
            try {
                await waitFor('the replica to become master', async () => {
                    const role: any = await promoted.sendCommand(['ROLE']);
                    return role[0] === 'master';
                });
                // Writes reach the new master once the client has followed it.
                await waitFor('a write on the new master', async () => {
                    await client.set('namptest:k2', 'v2');
                    return (await promoted.get('namptest:k2')) === 'v2';
                });
                assert.equal(await laddr(client), `${PUBLIC}:${replicaPort}`);
            } finally {
                promoted.destroy();
            }
        } finally {
            await client.close();
        }
    }
);

test(
    'keeps asking when no Sentinel answers at first',
    { skip: !hasRedis && 'no redis-server installed', timeout: 60000 },
    async () => {
        const late = sentinelPorts[2];
        const errors: unknown[] = [];
        const client: any = createRedisClient(clientConfig([late]), (err) =>
            errors.push(err)
        );
        try {
            // node-redis tries ~16 times a second apart, then gives up and
            // tears the client down; past that, only our retry (every
            // SENTINEL_RETRY_MS) can bring it back.
            await new Promise((r) => setTimeout(r, 18000));
            assert.ok(errors.length > 0, 'the failed connect is reported');
            startServer('sentinel-' + late, sentinelLines(late), true);
            // A fresh key: a forced failover may drop the last writes made
            // before it, so keys from the previous test are not reliable.
            await waitFor(
                'the client to write through the late Sentinel',
                async () => {
                    await client.set('namptest:k3', 'v3');
                    return (await client.get('namptest:k3')) === 'v3';
                },
                SENTINEL_RETRY_MS + 20000
            );
        } finally {
            await client.close();
        }
    }
);
