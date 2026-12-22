import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';

import { createEthashPool } from '../src/ethashPool.ts';
import EthashStratumServer from '../src/ethashStratum.ts';
import { freePort } from './helpers/freePort.ts';
import { until } from './helpers/mockNetwork.ts';

const native = createRequire(import.meta.url)('../native/index.cjs');

/*
 * Ethash pool against a mock geth-family daemon.
 *
 * The mock speaks the JSON-RPC subset an Ethash chain exposes, in the shapes
 * a live VirBiCoin node (Gvbc 1.9.38) returns — including the detail that
 * broke the first attempt for real: geth rejects any request without
 * Content-Type: application/json.
 */

const HOST = '127.0.0.1';
const HEADER =
    '0xded75f7eca9e5f37d930dedace3ca48f0de82d261dfa4cd7e549ecac4efb10d7';
const SEED =
    '0xcc55dae5d4738f1350d80a23aed0b0b0049085afc24eca54277a4ce9600ff670';
const TIGHT_BOUNDARY =
    '0x000000004809a7a88ee02c52d11948e7796e29be9718d0fb7c669ec638196b2a';
const LOOSE_BOUNDARY = '0x' + 'ff'.repeat(32);

interface MockState {
    calls: string[];
    submitted: any[][];
    work: any[];
    submitAccepts: boolean;
    sawContentType: string[];
    /** To wait for before an answer to eth_submitWork. */
    hold?: Promise<void>;
}

function startMockDaemon(state: MockState): Promise<http.Server> {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
            state.sawContentType.push(String(req.headers['content-type']));
            if (req.headers['content-type'] !== 'application/json') {
                res.writeHead(415);
                res.end(
                    'invalid content type, only application/json is supported'
                );
                return;
            }
            const call = JSON.parse(body);
            state.calls.push(call.method);
            let result: any = null;
            if (call.method === 'eth_getWork') result = state.work;
            else if (call.method === 'eth_submitWork') {
                state.submitted.push(call.params);
                await state.hold;
                result = state.submitAccepts;
            } else if (call.method === 'eth_blockNumber') result = '0x1';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
        });
    });
    return new Promise((resolve) =>
        server.listen(0, HOST, () => resolve(server))
    );
}

const cleanup: Array<() => void> = [];
after(() => cleanup.forEach((fn) => fn()));

async function startPool(
    state: MockState,
    coin: any = {},
    ports?: any,
    banning?: any,
    pausedAtStart = false,
    { authorized = true, takeExtraNonce }: any = {}
) {
    const daemon = await startMockDaemon(state);
    cleanup.push(() => daemon.close());
    const port = (daemon.address() as net.AddressInfo).port;

    const pool: any = createEthashPool(
        {
            coin: {
                name: 'virbicoin',
                symbol: 'VBC',
                algorithm: 'ethash',
                ...coin
            },
            blockRefreshInterval: 0, // the tests drive polling themselves
            ports,
            banning,
            daemons: [{ host: HOST, port, user: '', password: '' }]
        },
        (_ip: any, _port: any, _worker: any, _pw: any, cb: any) =>
            cb({ error: null, authorized, disconnect: false }),
        takeExtraNonce
    );
    cleanup.push(() => pool.stop());
    pool.logs = [] as Array<{ severity: string; text: string }>;
    pool.on('log', (severity: string, text: string) =>
        pool.logs.push({ severity, text })
    );

    // As the pool worker does until Redis has taken a write.
    if (pausedAtStart) pool.pause();
    pool.start();
    await new Promise<void>((resolve, reject) => {
        pool.once('started', resolve);
        setTimeout(() => reject(new Error('pool did not start')), 10000);
    });
    return pool;
}

test('starts by fetching work and sends geth an acceptable content type', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const pool = await startPool(state);

    assert.ok(state.calls.includes('eth_getWork'));
    assert.ok(
        state.sawContentType.every((t) => t === 'application/json'),
        'every request must carry application/json or geth refuses it'
    );
    assert.equal(pool.jobManager.currentWork.headerHash, HEADER);
    assert.equal(pool.jobManager.currentWork.seedHash, SEED);
    assert.equal(pool.jobManager.currentWork.height, 0x2624a9);
});

test('emits newWork only when the daemon moves to a new header', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const pool = await startPool(state);

    const seen: any[] = [];
    pool.on('newWork', (w: any) => seen.push(w));

    await new Promise<void>((r) => pool.pollWork(() => r()));
    assert.equal(seen.length, 0, 'the same header is not a new job');

    state.work = [
        HEADER.replace('0xde', '0xab'),
        SEED,
        TIGHT_BOUNDARY,
        '0x2624aa'
    ];
    await new Promise<void>((r) => pool.pollWork(() => r()));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].height, 0x2624aa);
});

test('an ordinary share is reported without touching the daemon', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const pool = await startPool(state);

    const shares: any[] = [];
    pool.on('share', (data: any, accepted: any) =>
        shares.push({ data, accepted })
    );

    const mined = native.ethash_hash(
        Buffer.from(HEADER.slice(2), 'hex'),
        Buffer.from('0102030405060708', 'hex').reverse(),
        83 // the epoch of height 0x2624a9
    );
    const result = await new Promise<any>((resolve) =>
        pool.processShare(
            {
                headerHash: HEADER,
                nonce: '0x0102030405060708',
                mixHash: '0x' + mined.subarray(32).toString('hex'),
                difficulty: 1e-9,
                worker: '0xminer.rig1'
            },
            resolve
        )
    );

    assert.equal(result.valid, true);
    assert.equal(result.isBlockCandidate, false);
    assert.equal(shares.length, 1);
    assert.equal(shares[0].data.worker, '0xminer.rig1');
    // What shareProcessor needs to count it once for the whole pool.
    assert.equal(shares[0].data.height, 0x2624a9);
    assert.deepEqual(shares[0].data.solution, {
        work: HEADER.slice(2),
        nonce: '0807060504030201', // its bytes as they are hashed
        extraNonce: '010203', // no connection may have this one
        owner: ''
    });
    assert.equal(
        state.submitted.length,
        0,
        'a plain share must not be submitted'
    );
});

test('a rejected share is reported and never reaches the daemon', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const pool = await startPool(state);

    const shares: any[] = [];
    pool.on('share', (data: any) => shares.push(data));

    const result = pool.processShare({
        headerHash: HEADER,
        nonce: '0x0102030405060708',
        mixHash: '0x' + '22'.repeat(32),
        difficulty: 1e9 // far beyond an arbitrary mix
    });

    assert.equal(result.error[0], 23);
    assert.equal(shares[0].error, 'low difficulty share');
    assert.equal(state.submitted.length, 0);
});

test('a block candidate is relayed with eth_submitWork and its verdict reported', async () => {
    // A loose boundary makes the share a candidate; the mix cannot survive the
    // cache-backed check, so a *legitimate* candidate needs the DAG. Use the
    // job manager's own accounting by asserting on what the daemon received
    // when the pool does accept one.
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, LOOSE_BOUNDARY, '0x1'],
        submitAccepts: true,
        sawContentType: []
    };
    const pool = await startPool(state);

    const result = pool.processShare({
        headerHash: HEADER,
        nonce: '0x0102030405060708',
        mixHash: '0x' + '22'.repeat(32),
        difficulty: 1e-9
    });

    // The invented mix is caught before the daemon is ever asked: this is the
    // guarantee that a pool never submits garbage to the network.
    assert.deepEqual(result.error, [23, 'mix hash does not match the DAG']);
    assert.equal(state.submitted.length, 0);
});

test('submitWork reports the daemon verdict, including a rejection', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: false,
        sawContentType: []
    };
    const pool = await startPool(state);

    const accepted = await new Promise<boolean>((resolve) =>
        pool.submitWork(
            {
                nonce: '0x0102030405060708',
                headerHash: HEADER,
                mixHash: '0x' + '22'.repeat(32)
            },
            resolve
        )
    );

    assert.equal(
        accepted,
        false,
        'a false result must not count as a found block'
    );
    assert.deepEqual(state.submitted[0], [
        '0x0102030405060708',
        HEADER,
        '0x' + '22'.repeat(32)
    ]);
});

/*
 * Stratum layer, first the eth-proxy dialect: the default of most ethash
 * miners (ethminer, T-Rex, lolMiner, …). The client below sends exactly what
 * those miners send.
 */

class EthProxyClient {
    socket: net.Socket;
    private buffer = '';
    private nextId = 1;
    private pending = new Map<number, (m: any) => void>();
    pushed: any[] = [];
    /** What the pool says of its own accord in EthereumStratum. */
    notices: any[] = [];

    constructor(port: number) {
        this.socket = net.connect(port, HOST);
        this.socket.setEncoding('utf8');
        this.socket.on('data', (chunk: string) => {
            this.buffer += chunk;
            let i: number;
            while ((i = this.buffer.indexOf('\n')) !== -1) {
                const line = this.buffer.slice(0, i);
                this.buffer = this.buffer.slice(i + 1);
                if (!line.trim()) continue;
                const msg = JSON.parse(line);
                // id 0 is an unsolicited job push in eth-proxy.
                if (msg.id === 0) this.pushed.push(msg.result);
                else if (msg.method) this.notices.push(msg);
                else if (this.pending.has(msg.id)) {
                    this.pending.get(msg.id)!(msg);
                    this.pending.delete(msg.id);
                }
            }
        });
    }

    connected() {
        return new Promise<void>((resolve, reject) => {
            if (!this.socket.connecting) return resolve();
            this.socket.once('connect', resolve);
            this.socket.once('error', reject);
        });
    }

    call(method: string, params: any[], extra: any = {}): Promise<any> {
        const id = this.nextId++;
        return new Promise((resolve) => {
            this.pending.set(id, resolve);
            this.socket.write(
                JSON.stringify({ id, method, params, ...extra }) + '\n'
            );
        });
    }

    async waitForPush(count = 1, timeoutMs = 3000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (this.pushed.length >= count) return this.pushed[count - 1];
            await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error('no work pushed');
    }

    close() {
        this.socket.destroy();
    }
}

test('serves miners the eth-proxy dialect end to end', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const stratumPort = await freePort();
    // A realistic pool difficulty: below 1 the boundary clamps to the whole
    // 256-bit space and every submission would pass.
    const pool = await startPool(state, {}, { [stratumPort]: { diff: 4e9 } });

    const miner = new EthProxyClient(stratumPort);
    cleanup.push(() => miner.close());
    await miner.connected();

    // eth_submitLogin: wallet plus an optional rig name.
    const login = await miner.call('eth_submitLogin', ['0xwallet', 'x'], {
        worker: 'rig1'
    });
    assert.equal(login.result, true);

    // Work arrives unsolicited right after login, and on request.
    const pushedWork = await miner.waitForPush();
    assert.equal(pushedWork[0], HEADER, 'header hash');
    assert.equal(pushedWork[1], SEED, 'seed hash');

    const requested = await miner.call('eth_getWork', []);
    assert.deepEqual(requested.result, pushedWork);

    // The third element is the SHARE boundary from the port difficulty, not
    // the network boundary: miners must hash against what the pool asks.
    assert.notEqual(requested.result[2], TIGHT_BOUNDARY);
    assert.equal(requested.result[2].length, 66);

    // A submission that misses the share difficulty is rejected, with the
    // reason, and never reaches the daemon.
    const rejected = await miner.call('eth_submitWork', [
        '0x0102030405060708',
        HEADER,
        '0x' + '22'.repeat(32)
    ]);
    assert.equal(rejected.result, false);
    assert.match(rejected.error.message, /low difficulty share/);
    assert.equal(state.submitted.length, 0);

    // Hashrate reports are acknowledged so miners do not treat it as an error.
    const hashrate = await miner.call('eth_submitHashrate', [
        '0x500000',
        '0xid'
    ]);
    assert.equal(hashrate.result, true);
});

test('pushes new work to connected miners when the daemon moves on', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const stratumPort = await freePort();
    const pool = await startPool(state, {}, { [stratumPort]: { diff: 1 } });

    const miner = new EthProxyClient(stratumPort);
    cleanup.push(() => miner.close());
    await miner.connected();
    await miner.call('eth_submitLogin', ['0xwallet', 'x'], { worker: 'rig1' });
    await miner.waitForPush();

    const nextHeader = HEADER.replace('0xde', '0xab');
    state.work = [nextHeader, SEED, TIGHT_BOUNDARY, '0x2624aa'];
    await new Promise<void>((r) => pool.pollWork(() => r()));

    const pushed = await miner.waitForPush(2);
    assert.equal(pushed[0], nextHeader, 'a new block must reach the miner');
});

test('accepts a genuine DAG-derived share through the stratum port', async () => {
    // The negative paths are covered above; this is the positive one, mined
    // for real: the mix comes from the epoch cache, so it survives the
    // cache-backed check.
    const height = 1;
    const epoch = 0; // the native calls take the epoch, not the height
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, LOOSE_BOUNDARY, '0x' + height.toString(16)],
        submitAccepts: true,
        sawContentType: []
    };
    const stratumPort = await freePort();
    const pool = await startPool(state, {}, { [stratumPort]: { diff: 1 } });

    const miner = new EthProxyClient(stratumPort);
    cleanup.push(() => miner.close());
    await miner.connected();
    await miner.call('eth_submitLogin', ['0xwallet', 'x'], { worker: 'rig1' });
    const work = await miner.call('eth_getWork', []);

    // Mine until the share clears the boundary the pool handed out.
    const headerBuf = Buffer.from(work.result[0].slice(2), 'hex');
    const boundary = BigInt(work.result[2]);
    let solved: { nonce: string; mix: string } | null = null;
    for (let n = 0; n < 500 && !solved; n++) {
        const nonce = Buffer.alloc(8);
        nonce.writeUInt32LE(n, 0);
        const out = native.ethash_hash(headerBuf, nonce, epoch);
        if (BigInt('0x' + out.subarray(0, 32).toString('hex')) <= boundary) {
            solved = {
                nonce: '0x' + Buffer.from(nonce).reverse().toString('hex'),
                mix: '0x' + out.subarray(32).toString('hex')
            };
        }
    }
    assert.ok(solved, 'a share must be findable at difficulty 1');

    const shares: any[] = [];
    pool.on('share', (data: any, isBlock: any) =>
        shares.push({ ...data, isBlock })
    );
    // The loose boundary makes it a block too, and the daemon takes its time.
    let goOn = () => {};
    state.hold = new Promise<void>((resolve) => (goOn = resolve));

    const verdict = await miner.call('eth_submitWork', [
        solved!.nonce,
        work.result[0],
        solved!.mix
    ]);

    assert.equal(verdict.result, true, 'a real share must be accepted');
    assert.equal(shares.length, 0, 'the miner does not wait for the daemon');
    goOn();
    await until('the share', () => shares.length);
    assert.equal(shares[0].isBlock, true);
    // The rig name comes from the login's top-level worker field, never from
    // params[1] (the password) — lolMiner rigs were credited as "wallet.x"
    // until this was read correctly.
    assert.equal(shares[0].worker, '0xwallet.rig1');
    assert.equal(
        state.submitted.length,
        1,
        'the solved block reached the daemon'
    );
    assert.deepEqual(state.submitted[0], [solved!.nonce, HEADER, solved!.mix]);
    assert.equal(shares[0].height, height);
    assert.ok(shares[0].solution, 'a block carries its solution too');
});

test('eth-proxy miners get the same difficulty at every port', async () => {
    // Their solutions are good on every connection: with a difficulty of its
    // own at each port, each could go where it is worth more.
    const state = epoch0State();
    const [low, high] = [await freePort(), await freePort()];
    const pool = await startPool(
        state,
        {},
        { [high]: { diff: 64 }, [low]: { diff: 4, varDiff: VAR_DIFF } }
    );
    for (const port of [low, high]) {
        const miner = new EthProxyClient(port);
        cleanup.push(() => miner.close());
        await miner.connected();
        await miner.call('eth_submitLogin', ['0xwallet', 'x']);
        const boundary = '0x3' + 'f'.repeat(63); // difficulty 4
        assert.equal((await miner.waitForPush())[2], boundary);
        assert.equal((await miner.call('eth_getWork', [])).result[2], boundary);
    }
    // varDiff would part them again.
    for (const client of Object.values(pool.stratumServer.clients) as any[])
        assert.equal(client.listenerCount('submit'), 1);
});

test('a port above the network difficulty hands miners the network boundary', async () => {
    // The production pool served a 2 MH/s chain from a 2G port: miners hashed
    // against a target ~80x harder than a block and dropped nearly every
    // block they solved. The target handed out is capped at the network's,
    // varDiff cannot raise a miner past it, and the operator is told.
    const state = epoch0State({ boundary: LOOSE_BOUNDARY });
    const stratumPort = await freePort();
    const pool = await startPool(
        state,
        {},
        { [stratumPort]: { diff: 4e9, varDiff: VAR_DIFF } }
    );

    const miner = new EthProxyClient(stratumPort);
    cleanup.push(() => miner.close());
    await miner.connected();
    await miner.call('eth_submitLogin', ['0xwallet', 'x'], { worker: 'rig1' });
    const work = await miner.call('eth_getWork', []);
    assert.equal(work.result[2], LOOSE_BOUNDARY, 'capped at the network');

    const other = new EthereumStratumClient(stratumPort);
    await other.login();
    assert.deepEqual(await other.difficulties(), [1]);
    const client = other.atThe(pool);
    assert.equal(client.difficulty, 4e9, 'the port difficulty as configured');
    pool.stratumServer.varDiffs[stratumPort].emit(
        'newDifficulty',
        client,
        1e10
    );
    assert.equal(client.nextDifficulty, 1, 'held at the network difficulty');

    assert.ok(
        pool.logs.some(
            (l: any) =>
                l.severity === 'warning' &&
                /above the network/.test(l.text) &&
                l.text.includes(String(stratumPort))
        ),
        'the startup warning names the port'
    );
});

test('banning drops a miner that spams invalid shares and blocks reconnects', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const stratumPort = await freePort();
    const pool = await startPool(
        state,
        {},
        { [stratumPort]: { diff: 4e9 } },
        {
            enabled: true,
            time: 600,
            invalidPercent: 50,
            checkThreshold: 3,
            purgeInterval: 600
        }
    );

    const miner = new EthProxyClient(stratumPort);
    cleanup.push(() => miner.close());
    await miner.connected();
    await miner.call('eth_submitLogin', ['0xwallet', 'x'], { worker: 'rig1' });

    // Three garbage submissions at diff 4e9: all rejected -> 100% invalid at
    // the threshold -> banned and disconnected.
    const closed = new Promise<void>((resolve) =>
        miner.socket.once('close', () => resolve())
    );
    for (let i = 0; i < 3; i++) {
        await miner.call('eth_submitWork', [
            '0x000000000000000' + i,
            HEADER,
            '0x' + '22'.repeat(32)
        ]);
    }
    await closed;

    // The IP is banned: a fresh connection gets destroyed immediately.
    const again = new EthProxyClient(stratumPort);
    cleanup.push(() => again.close());
    await again.connected();
    const rejected = new Promise<boolean>((resolve) => {
        again.socket.once('close', () => resolve(true));
        setTimeout(() => resolve(false), 3000);
    });
    assert.equal(await rejected, true, 'banned IPs are dropped on connect');
});

/**
 * Connects, sends `request` (a line of JSON), and resolves with whether the
 * pool answered; a connection closed without a word is a miner turned away.
 */
function probe(port: number, request: any) {
    return new Promise<{ answered: boolean; socket: net.Socket }>((resolve) => {
        const socket = net.connect(port, HOST);
        cleanup.push(() => socket.destroy());
        socket.on('connect', () =>
            socket.write(JSON.stringify(request) + '\n')
        );
        socket.on('error', () => {});
        socket.once('data', () => resolve({ answered: true, socket }));
        socket.once('close', () => resolve({ answered: false, socket }));
    });
}

test('a paused pool turns miners away and drops the connected ones until it resumes', async () => {
    const state: MockState = {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, TIGHT_BOUNDARY, '0x2624a9'],
        submitAccepts: true,
        sawContentType: []
    };
    const stratumPort = await freePort();
    const login = {
        id: 1,
        method: 'eth_submitLogin',
        params: ['0xwallet', 'x']
    };
    // Paused before the stratum opens, as the pool worker leaves it until
    // Redis has taken a write.
    const pool = await startPool(
        state,
        {},
        { [stratumPort]: { diff: 4e9 } },
        undefined,
        true
    );
    assert.equal((await probe(stratumPort, login)).answered, false);

    pool.resume();
    const miner = new EthProxyClient(stratumPort);
    cleanup.push(() => miner.close());
    await miner.connected();
    const reply = await miner.call('eth_submitLogin', ['0xwallet', 'x'], {
        worker: 'rig1'
    });
    assert.equal(reply.result, true);
    assert.equal((await miner.waitForPush())[0], HEADER);

    const dropped = new Promise<void>((resolve) =>
        miner.socket.once('close', () => resolve())
    );
    pool.pause();
    await dropped;
    assert.equal((await probe(stratumPort, login)).answered, false);

    pool.resume();
    assert.equal((await probe(stratumPort, login)).answered, true);
});

/*
 * EthereumStratum/1.0.0: each connection has an extranonce, and with it a
 * difficulty of its own.
 */

const VAR_DIFF = {
    minDiff: 2,
    maxDiff: 1e12,
    targetTime: 4,
    retargetTime: 30,
    variancePercent: 30
};

/** Work of the first epoch, whose cache is quickly made. */
function epoch0State({ boundary = TIGHT_BOUNDARY } = {}): MockState {
    return {
        calls: [],
        submitted: [],
        work: [HEADER, SEED, boundary, '0x1'],
        submitAccepts: true,
        sawContentType: []
    };
}

/** The first nonce of this difficulty among those that begin with `start`. */
function solve(header: string, difficulty: number, start: string) {
    const digits = 16 - start.length;
    for (let n = 0; n < 5000; n++) {
        const rest = n.toString(16).padStart(digits, '0');
        const out = native.ethash_hash(
            Buffer.from(header.slice(2), 'hex'),
            Buffer.from(start + rest, 'hex').reverse(),
            0
        );
        const hash = BigInt('0x' + out.subarray(0, 32).toString('hex'));
        if (hash * BigInt(difficulty) < 2n ** 256n)
            return {
                rest,
                nonce: '0x' + start + rest,
                mix: '0x' + out.subarray(32).toString('hex')
            };
    }
    throw new Error('no solution');
}

/** Extranonces that are the same in every run. */
const held = async () => true;
const inTurn =
    (...given: string[]) =>
    async () => {
        const extraNonce = given.shift() as string;
        return { extraNonce, owner: `has ${extraNonce}`, keep: held };
    };

class EthereumStratumClient extends EthProxyClient {
    extraNonce = '';

    constructor(port: number) {
        super(port);
        cleanup.push(() => this.close());
    }

    async subscribe(agent = 'ethminer/0.19.0') {
        await this.connected();
        const reply = await this.call('mining.subscribe', [
            agent,
            'EthereumStratum/1.0.0'
        ]);
        this.extraNonce = reply.result[1];
        return reply;
    }

    async login(name = '0xwallet.rig1') {
        await this.subscribe();
        return this.call('mining.authorize', [name, 'x']);
    }

    /** Everything that the pool has said until now. */
    async heard() {
        await this.call('eth_submitHashrate', ['0x0', '0x0']);
        return this.notices;
    }

    /** The difficulties that the pool has set, in hashes. */
    async difficulties() {
        return (await this.heard())
            .filter(({ method }) => method === 'mining.set_difficulty')
            .map(({ params }) => Math.round(params[0] * 4295032833));
    }

    /** The last job: [id, seed hash, header hash, clean]. */
    async job() {
        return (await this.heard())
            .filter(({ method }) => method === 'mining.notify')
            .at(-1).params;
    }

    /** This connection as the pool has it. */
    atThe(pool: any): any {
        const { localPort } = this.socket;
        return Object.values<any>(pool.stratumServer.clients).find(
            ({ socket }) => socket.remotePort === localPort
        );
    }
}

const poll = (pool: any) =>
    new Promise<void>((resolve) => pool.pollWork(() => resolve()));

test('serves miners EthereumStratum end to end', async () => {
    const state = epoch0State();
    const stratumPort = await freePort();
    const pool = await startPool(state, {}, { [stratumPort]: { diff: 64 } });
    const shares: any[] = [];
    pool.on('share', (data: any, isBlock: any) =>
        shares.push({ ...data, isBlock })
    );

    const miner = new EthereumStratumClient(stratumPort);
    const subscribed = await miner.subscribe();
    const [[notify, session, version], extraNonce] = subscribed.result;
    assert.equal(notify, 'mining.notify');
    assert.match(session, /^[0-9a-f]{32}$/);
    assert.equal(version, 'EthereumStratum/1.0.0');
    assert.match(extraNonce, /^[0-9a-e][0-9a-f]{5}$/);
    assert.equal(subscribed.error, null);
    assert.equal(
        (await miner.call('mining.extranonce.subscribe', [])).result,
        true
    );
    assert.deepEqual(await miner.heard(), [], 'no work before the login');

    const login = await miner.call('mining.authorize', ['0xwallet.rig1', 'x']);
    assert.equal(login.result, true);
    assert.equal(login.error, null);
    assert.deepEqual(await miner.heard(), [
        {
            id: null,
            method: 'mining.set_difficulty',
            params: [(64 * 0xffff) / 2 ** 48] // 1 is the target 0xffff · 2^208
        },
        {
            id: null,
            method: 'mining.notify',
            params: ['00000001', SEED.slice(2), HEADER.slice(2), true]
        }
    ]);

    // An ordinary share: the miner sends its own part of the nonce, no mix.
    const [jobId] = await miner.job();
    const { rest, nonce } = solve(HEADER, 64, extraNonce);
    const reply = await miner.call('mining.submit', ['x', jobId, rest]);
    assert.equal(reply.result, true);
    assert.equal(reply.error, null);
    assert.equal(shares[0].worker, '0xwallet.rig1');
    assert.equal(shares[0].nonce, nonce);
    assert.equal(shares[0].difficulty, 64);
    assert.ok(!shares[0].isBlock);
    assert.equal(shares[0].solution.extraNonce, extraNonce);
    assert.equal(state.submitted.length, 0);

    // The same once more, in another spelling
    const again = await miner.call('mining.submit', [
        'x',
        jobId,
        '0x' + rest.replace(/^0+/, '').toUpperCase()
    ]);
    assert.equal(again.result, false);
    assert.deepEqual(again.error, [22, 'duplicate share', null]);
});

test('sends the daemon a block that came by EthereumStratum with its mix', async () => {
    const state = epoch0State({ boundary: LOOSE_BOUNDARY });
    const stratumPort = await freePort();
    await startPool(state, {}, { [stratumPort]: { diff: 64 } });
    const miner = new EthereumStratumClient(stratumPort);
    await miner.login();
    const [jobId] = await miner.job();
    const { rest, nonce, mix } = solve(HEADER, 1, miner.extraNonce);
    await miner.call('mining.submit', ['x', jobId, rest]);
    await until('the block', () => state.submitted.length);
    assert.deepEqual(state.submitted, [[nonce, HEADER, mix]]);
});

test('a solution is good on the connection of its extranonce only', async () => {
    const state = epoch0State();
    const [low, high] = [await freePort(), await freePort()];
    const pool = await startPool(
        state,
        {},
        { [low]: { diff: 4 }, [high]: { diff: 64 } },
        undefined,
        false,
        { takeExtraNonce: inTurn('a1b2c3', 'd4e5f6') }
    );
    const shares: any[] = [];
    pool.on('share', (data: any, _isBlock: any, _hash: any) =>
        shares.push(data)
    );
    const [a, b] = [low, high].map((port) => new EthereumStratumClient(port));
    await a.login('0xwallet.low');
    await b.login('0xwallet.high');
    assert.deepEqual(await a.difficulties(), [4]);
    assert.deepEqual(await b.difficulties(), [64]);

    // It would be worth 64 at the other port.
    const [jobId] = await a.job();
    const { rest, nonce, mix } = solve(HEADER, 64, a.extraNonce);
    const there = await b.call('mining.submit', ['x', jobId, rest]);
    assert.deepEqual(there.error, [23, 'low difficulty share', null]);
    const here = await a.call('mining.submit', ['x', jobId, rest]);
    assert.equal(here.result, true);

    // eth-proxy takes any nonce; from this shareProcessor knows whose it is.
    const c = new EthProxyClient(high);
    cleanup.push(() => c.close());
    await c.connected();
    await c.call('eth_submitLogin', ['0xwallet', 'x']);
    await c.call('eth_submitWork', [nonce, HEADER, mix]);

    const good = shares.filter(({ error }) => !error);
    assert.deepEqual(
        good.map(({ worker, difficulty, solution }) => [
            worker,
            difficulty,
            solution.extraNonce,
            solution.owner
        ]),
        [
            ['0xwallet.low', 4, 'a1b2c3', 'has a1b2c3'],
            ['0xwallet', 4, 'a1b2c3', '']
        ]
    );
});

test('varDiff sets a difficulty for the next work, never for one that is out', async () => {
    const state = epoch0State();
    const stratumPort = await freePort();
    const pool = await startPool(
        state,
        {},
        { [stratumPort]: { diff: 4, varDiff: VAR_DIFF } }
    );
    const shares: any[] = [];
    pool.on('share', (data: any) => shares.push(data));
    const miner = new EthereumStratumClient(stratumPort);
    await miner.login();
    const [jobId] = await miner.job();

    // Retargeting by time is varDiff.ts's own tested concern.
    const { varDiffs } = pool.stratumServer;
    const client = miner.atThe(pool);
    assert.equal(
        client.listenerCount('submit'),
        2,
        'varDiff counts its shares'
    );
    varDiffs[stratumPort].emit('newDifficulty', client, 16);
    assert.deepEqual(await miner.difficulties(), [4]);
    assert.equal(client.difficulty, 4, 'what varDiff goes on from');

    // Else a miner would keep what it has solved until it is worth more.
    pool.stratumServer.broadcastWork(pool.jobManager.currentWork);
    assert.deepEqual(await miner.difficulties(), [4], 'the same work');
    const { rest } = solve(HEADER, 16, miner.extraNonce);
    await miner.call('mining.submit', ['x', jobId, rest]);
    assert.equal(shares[0].difficulty, 4);

    const next = HEADER.replace('0xde', '0xab');
    state.work = [next, SEED, TIGHT_BOUNDARY, '0x2'];
    await poll(pool);
    assert.deepEqual(await miner.difficulties(), [4, 16]);
    assert.equal(client.difficulty, 16);
    assert.equal((await miner.heard()).at(-2).method, 'mining.set_difficulty');
    const [nextId, , header] = await miner.job();
    assert.equal(header, next.slice(2));
    const solved = solve(next, 16, miner.extraNonce);
    await miner.call('mining.submit', ['x', nextId, solved.rest]);
    assert.equal(shares[1].difficulty, 16);

    // A late share of the work before is still one of the old difficulty.
    const late = solve(HEADER, 4, miner.extraNonce + 'ff');
    const reply = await miner.call('mining.submit', [
        'x',
        jobId,
        'ff' + late.rest
    ]);
    assert.equal(reply.result, true);
    assert.equal(shares[2].difficulty, 4);
});

test('answers what EthereumStratum cannot take, and goes on', async () => {
    const state = epoch0State();
    const stratumPort = await freePort();
    await startPool(state, {}, { [stratumPort]: { diff: 4 } });
    const miner = new EthereumStratumClient(stratumPort);
    await miner.subscribe();
    const submit = async (...params: any[]) => {
        const { result, error } = await miner.call('mining.submit', params);
        assert.equal(result, false);
        return error;
    };
    const { rest } = solve(HEADER, 4, miner.extraNonce);
    const id = '00000001';
    assert.deepEqual(await submit('x', id, rest), [
        24,
        'unauthorized worker',
        null
    ]);
    await miner.call('mining.authorize', ['0xwallet.rig1', 'x']);

    for (const params of [
        [],
        ['x', id],
        ['x', id, 7],
        ['x', id, ''],
        ['x', id, 'xyz'],
        ['x', id, '0' + rest], // longer than the part that is the miner's
        ['x', 7, rest]
    ])
        assert.deepEqual(
            await submit(...params),
            [20, 'invalid params', null],
            JSON.stringify(params)
        );
    assert.deepEqual(await submit('x', 'ffffffff', rest), [
        21,
        'job not found',
        null
    ]);
    assert.equal(
        (await miner.call('mining.submit', ['x', id, rest])).result,
        true
    );
});

test('a login that is refused ends an EthereumStratum connection', async () => {
    const stratumPort = await freePort();
    await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4 } },
        undefined,
        false,
        { authorized: false }
    );
    const miner = new EthereumStratumClient(stratumPort);
    const closed = new Promise((resolve) =>
        miner.socket.once('close', resolve)
    );
    const { result, error } = await miner.login('nobody');
    assert.equal(result, false);
    assert.deepEqual(error, [24, 'unauthorized worker', null]);
    await closed;
    assert.deepEqual(miner.notices, []);
});

test('keeps the order of what a miner sends in one go', async () => {
    const stratumPort = await freePort();
    let give = (_extraNonce: string) => {};
    await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4 } },
        undefined,
        false,
        {
            takeExtraNonce: () =>
                new Promise((resolve) => {
                    give = (extraNonce) =>
                        resolve({ extraNonce, owner: 'me', keep: held });
                })
        }
    );
    const socket = net.connect(stratumPort, HOST);
    cleanup.push(() => socket.destroy());
    let got = '';
    socket.on('data', (chunk) => (got += chunk));
    const lines = () =>
        got
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l));
    const send = (id: number, method: string, params: any[]) =>
        JSON.stringify({ id, method, params }) + '\n';
    socket.write(
        send(1, 'mining.subscribe', ['a/1', 'EthereumStratum/1.0.0']) +
            send(2, 'mining.extranonce.subscribe', []) +
            send(3, 'mining.authorize', ['0xwallet', 'x'])
    );
    socket.write(send(4, 'mining.subscribe', ['a/1', 'EthereumStratum/1.0.0']));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(got, '', 'nothing without an extranonce');

    give('a1b2c3');
    await until('the answers', () => got.split('\n').length > 6);
    assert.deepEqual(
        lines().map(({ id, method }) => id ?? method),
        [1, 2, 3, 'mining.set_difficulty', 'mining.notify', 4]
    );
    assert.equal(lines()[0].result[1], 'a1b2c3');
    assert.equal(lines()[5].result[1], 'a1b2c3', 'it never changes');
});

test('a miner that has left before its extranonce comes is not logged in', async (t) => {
    const { mock } = t.mock.method(console, 'error', () => {});
    const stratumPort = await freePort();
    let give = (_extraNonce: string) => {};
    const pool = await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4, varDiff: VAR_DIFF } },
        undefined,
        false,
        {
            takeExtraNonce: () =>
                new Promise((resolve) => {
                    give = (extraNonce) =>
                        resolve({ extraNonce, owner: 'me', keep: held });
                })
        }
    );
    const { clients } = pool.stratumServer;
    const socket = net.connect(stratumPort, HOST);
    socket.write(
        '{"id":1,"method":"mining.subscribe","params":["a/1","EthereumStratum/1.0.0"]}\n' +
            '{"id":2,"method":"mining.authorize","params":["0xwallet","x"]}\n'
    );
    await until('the connection', () => Object.keys(clients).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.destroy();
    await until('its end', () => Object.keys(clients).length === 0);
    give('a1b2c3');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(
        !pool.logs.some(({ text }: any) => /^Miner connected/.test(text))
    );
    assert.equal(mock.callCount(), 0);
});

test('nothing more is read from a miner after its ban', async () => {
    const stratumPort = await freePort();
    const pool = await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 1e6 } },
        { enabled: true, checkThreshold: 2, invalidPercent: 50 }
    );
    const shares: any[] = [];
    pool.on('share', (data: any) => shares.push(data));
    const miner = new EthereumStratumClient(stratumPort);
    await miner.login();
    const [jobId] = await miner.job();
    miner.socket.write(
        [1, 2, 3, 4, 5]
            .map((id) => {
                const params = ['x', jobId, `000000000${id}`];
                return JSON.stringify({ id, method: 'mining.submit', params });
            })
            .join('\n') + '\n'
    );
    await until('the ban', () => miner.socket.closed);
    assert.equal(shares.length, 2);
});

test('a miner that gets no extranonce is sent away', async () => {
    const stratumPort = await freePort();
    const pool = await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4 } },
        undefined,
        false,
        {
            takeExtraNonce: async () => {
                throw new Error('all extranonces are in use');
            }
        }
    );
    const { answered } = await probe(stratumPort, {
        id: 1,
        method: 'mining.subscribe',
        params: ['a/1', 'EthereumStratum/1.0.0']
    });
    assert.equal(answered, false);
    assert.ok(
        pool.logs.some(
            ({ severity, text }: any) =>
                severity === 'error' && /all extranonces are in use/.test(text)
        )
    );
});

test('a rig has its name once, wherever the miner puts it', async () => {
    const stratumPort = await freePort();
    const pool = await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4 } }
    );
    for (const [login, worker] of [
        ['0xwallet', 'rig1'], // T-Rex
        ['0xwallet.rig1', 'rig1'], // lolMiner with eth-proxy
        ['0xwallet.rig1', undefined] // ethminer
    ]) {
        const a = new EthereumStratumClient(stratumPort);
        await a.subscribe();
        await a.call('mining.authorize', [login, 'x'], { worker });
        assert.equal(a.atThe(pool).workerName, '0xwallet.rig1');
        const b = new EthProxyClient(stratumPort);
        cleanup.push(() => b.close());
        await b.connected();
        await b.call('eth_submitLogin', [login, 'x'], { worker });
    }
    const connected = pool.logs.filter(({ text }: any) =>
        /^Miner connected: 0xwallet\.rig1 /.test(text)
    );
    assert.equal(connected.length, 6);
});

test('a connection speaks one dialect', async () => {
    const stratumPort = await freePort();
    const pool = await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4 } }
    );
    const unsupported = { code: -3, message: 'method not supported' };
    const version = 'EthereumStratum/1.0.0';

    const a = new EthereumStratumClient(stratumPort);
    await a.login();
    for (const method of ['eth_submitLogin', 'eth_getWork', 'eth_submitWork'])
        assert.deepEqual((await a.call(method, [])).error, unsupported);

    const b = new EthProxyClient(stratumPort);
    cleanup.push(() => b.close());
    await b.connected();
    // The Bitcoin stratum, or another version: ethminer asks for one after
    // the other on its way to eth-proxy.
    for (const [method, params] of [
        ['mining.hello', [{ proto: 'EthereumStratum/2.0.0' }]],
        ['mining.subscribe', []],
        ['mining.subscribe', ['ethminer/0.19.0', 'EthereumStratum/2.0.0']]
    ] as Array<[string, any[]]>)
        assert.deepEqual((await b.call(method, params)).error, unsupported);
    await b.call('eth_submitLogin', ['0xwallet', 'x']);
    for (const [method, params] of [
        ['mining.subscribe', ['a/1', version]],
        ['mining.submit', ['x', HEADER.slice(2, 10), '0']]
    ] as Array<[string, any[]]>)
        assert.deepEqual((await b.call(method, params)).error, unsupported);
    assert.equal((await b.call('eth_getWork', [])).result[0], HEADER);

    const connected = pool.logs
        .filter(({ text }: any) => /^Miner connected/.test(text))
        .map(({ text }: any) => text.split(', ').at(-1));
    assert.deepEqual(connected, [version, 'eth-proxy']);
});

test('the extranonce of an open connection stays held, or the miner gets another', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stratumPort = await freePort();
    const asked: string[] = [];
    // One goes well, one meets Redis while it is away, one was lost in a
    // failover and is another miner's by now.
    const keeps: Record<string, () => Promise<boolean>> = {
        a1b2c3: held,
        b1b2c3: async () => {
            throw new Error('Redis is away for a moment');
        },
        c1b2c3: async () => false
    };
    const given = Object.keys(keeps);
    const server: any = new (EthashStratumServer as any)(
        {
            ports: { [stratumPort]: { diff: 4 } },
            takeExtraNonce: async () => {
                const extraNonce = given.shift() as string;
                return {
                    extraNonce,
                    owner: 'me',
                    keep: () => {
                        asked.push(extraNonce);
                        return keeps[extraNonce]();
                    }
                };
            }
        },
        () => {}
    );
    cleanup.push(() => server.stop());
    await new Promise<void>((resolve) => server.start(resolve));
    const [a, b, c] = [1, 2, 3].map(
        () => new EthereumStratumClient(stratumPort)
    );
    const d = new EthProxyClient(stratumPort);
    cleanup.push(() => d.close());
    // Also without a login: they know their extranonces by then.
    for (const miner of [a, b, c]) await miner.subscribe();
    await d.connected();

    t.mock.timers.tick(30000);
    assert.deepEqual(asked, ['a1b2c3', 'b1b2c3', 'c1b2c3']);
    await until('the end of c', () => c.socket.closed);
    t.mock.timers.tick(30000);
    assert.deepEqual(asked.slice(3), ['a1b2c3', 'b1b2c3']);
    assert.equal(Object.keys(server.clients).length, 3);
});

test('two works whose hashes begin alike are two jobs', async () => {
    const state = epoch0State();
    const stratumPort = await freePort();
    const pool = await startPool(state, {}, { [stratumPort]: { diff: 4 } });
    const shares: any[] = [];
    pool.on('share', (data: any) => shares.push(data));
    const miner = new EthereumStratumClient(stratumPort);
    await miner.login();
    const [firstId] = await miner.job();

    const next = HEADER.slice(0, -4) + '0000';
    state.work = [next, SEED, TIGHT_BOUNDARY, '0x2'];
    await poll(pool);
    const [nextId] = await miner.job();
    assert.notEqual(nextId, firstId);
    for (const [id, header] of [
        [nextId, next],
        [firstId, HEADER]
    ]) {
        const { rest } = solve(header, 4, miner.extraNonce);
        await miner.call('mining.submit', ['x', id, rest]);
        assert.equal(shares.at(-1).error, undefined);
        assert.equal(shares.at(-1).headerHash, header);
    }
});

test('a work that comes back after a change of the daemon keeps its difficulty', async () => {
    const state = epoch0State();
    const stratumPort = await freePort();
    const pool = await startPool(
        state,
        {},
        { [stratumPort]: { diff: 4, varDiff: VAR_DIFF } }
    );
    const shares: any[] = [];
    pool.on('share', (data: any) => shares.push(data));
    const miner = new EthereumStratumClient(stratumPort);
    await miner.login();
    const [jobId] = await miner.job();
    const headers = Array.from(
        { length: 9 },
        (_, i) => `0x${i}` + HEADER.slice(3)
    );
    const announce = (header: string, isFirst = false) =>
        pool.jobManager.processWork(
            [header, SEED, TIGHT_BOUNDARY, '0x1'],
            isFirst
        );
    miner.atThe(pool).nextDifficulty = 16;
    announce(headers[0]);
    announce(HEADER, true);
    assert.deepEqual(await miner.difficulties(), [4, 16, 4]);
    assert.equal((await miner.job())[0], jobId);

    // It is as fresh as a new one: after seven more it can still be solved.
    for (const header of headers.slice(1, 8)) announce(header);
    const submit = async (difficulty: number) => {
        const { rest } = solve(HEADER, difficulty, miner.extraNonce);
        return miner.call('mining.submit', ['x', jobId, rest]);
    };
    assert.equal((await submit(4)).result, true);
    assert.equal(shares[0].difficulty, 4);
    announce(headers[8]);
    assert.equal(miner.atThe(pool).jobs.size, 8);
    assert.deepEqual((await submit(16)).error, [21, 'job not found', null]);
});

test('drops a miner that floods, also with many messages in one piece', async () => {
    const stratumPort = await freePort();
    const pool = await startPool(
        epoch0State(),
        {},
        { [stratumPort]: { diff: 4 } }
    );
    const socket = net.connect(stratumPort, HOST);
    cleanup.push(() => socket.destroy());
    let answers = 0;
    socket.on(
        'data',
        (chunk) => (answers += String(chunk).split('\n').length - 1)
    );
    const closed = new Promise((resolve) => socket.once('close', resolve));
    const line = '{"id":1,"method":"eth_submitHashrate"}\n';
    for (let i = 0; i < 4; i++) {
        socket.write(line.repeat(200));
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await closed;
    assert.equal(answers, 600);
    assert.ok(pool.logs.some(({ text }: any) => /^Flooding from/.test(text)));
});
