import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import type net from 'node:net';

import { brokenWay } from './helpers/brokenRedis.ts';
import { ADDRESS, HOST, until, within } from './helpers/mockNetwork.ts';

/*
 * When a found block is given up (Bitcoin-type payments). Another daemon of
 * the pool may have taken it: the payment daemon then does not know it until
 * it has come that far, or is on another branch for a while. And what happens
 * when the payment daemon, Redis or the process stops in the middle of it all:
 * nobody is paid twice, and every payment is in the books.
 *
 * Real Redis on REDIS_TEST_PORT (default 6399, skipped when absent); the
 * wallet is a mock.
 */

const PORT = Number(process.env.REDIS_TEST_PORT || 6399);
const REDIS_HOST = process.env.REDIS_TEST_HOST || '127.0.0.1';
const INTERVAL = 31;
const ROUND = 1000; // the height of the found block
const MINER = `${ADDRESS}.rig`;
// the keys of this run only: another run may use the same Redis at the same time
const RUN = `paytest_${process.pid}_${Date.now().toString(36)}`;

// The processor has no stop(), and runs every 30 s or more: here a test starts
// each run, and so the next try to set it up, a minute after one that failed.
// Its other timers, and its connections to Redis, are ended after the tests.
const real = { setTimeout, setInterval };
const timers = new Set<ReturnType<typeof setTimeout>>();
let nextRun: (() => void) | undefined;
let nextTry: (() => void) | undefined;
Object.assign(globalThis, {
    setTimeout: (fn: any, ms?: number, ...rest: any[]) => {
        if (ms === INTERVAL * 1000) nextRun = fn;
        else if (ms === 60000) nextTry = fn;
        else {
            const timer = (real.setTimeout as any)(fn, ms, ...rest);
            timers.add(timer);
            return timer;
        }
    },
    setInterval: (...args: any[]) => {
        const timer = (real.setInterval as any)(...args);
        timers.add(timer);
        return timer;
    }
});
// This file runs before the processor is loaded, so that its clients are
// made here and can be closed.
const redisModule = createRequire(import.meta.url)('redis');
const { createClient } = redisModule;
const clients: any[] = [];
redisModule.createClient = (...args: any[]) => {
    const client = createClient(...args);
    clients.push(client);
    return client;
};
const { default: setupPayments } = await import('../src/paymentProcessor.ts');
const wallets: http.Server[] = [];
const ways: Array<{ close(): void }> = [];

let redis: any;
let available = false;
before(async () => {
    redis = createClient({
        socket: { host: REDIS_HOST, port: PORT, reconnectStrategy: false }
    });
    redis.on('error', () => {});
    await redis.connect().then(
        () => (available = true),
        () => {}
    );
});
after(async () => {
    // Each part on its own, and none for ever: one that fails or hangs leaves
    // the others to do, and the first error is told at the end.
    const parts: Array<[string, () => unknown, 'by steps'?]> = [
        [
            'the globals',
            () => {
                Object.assign(globalThis, real);
                redisModule.createClient = createClient;
            }
        ],
        ['the timers', () => timers.forEach((timer) => clearTimeout(timer))],
        ...clients.map((client, i): [string, () => unknown] => [
            `connection ${i} of the processor`,
            () => client.isOpen && client.destroy()
        ]),
        ...wallets.map((wallet, i): [string, () => unknown] => [
            `wallet ${i}`,
            () =>
                new Promise<void>((resolve) => {
                    wallet.closeAllConnections();
                    wallet.close(() => resolve());
                })
        ]),
        ['the broken ways', () => ways.forEach((way) => way.close())],
        [
            'the keys of this run',
            async () => {
                if (!available) return;
                // SCAN, which does not block Redis, a step at a time: each
                // step has its limit, and a DEL that fails is tried once more
                // and then told at the end, after the other pages. A Redis
                // that grows all the time could keep SCAN going for ever: it
                // has a minute in all.
                const end = Date.now() + 60_000;
                const failed: unknown[] = [];
                let cursor = '0';
                for (;;) {
                    if (Date.now() > end)
                        throw new Error('SCAN did not end in a minute');
                    const page = await within<{
                        cursor: unknown;
                        keys: string[];
                    }>(
                        'a step of SCAN',
                        redis.scan(cursor, { MATCH: `${RUN}_*`, COUNT: 1000 })
                    );
                    cursor = String(page.cursor);
                    if (page.keys.length)
                        await within('DEL', redis.del(page.keys))
                            .catch(() =>
                                within('DEL again', redis.del(page.keys))
                            )
                            .catch((error) => failed.push(error));
                    if (cursor === '0') break;
                }
                if (failed.length) throw failed[0];
            },
            'by steps'
        ],
        ['our connection', () => redis.isOpen && redis.destroy()]
    ];
    const failed: unknown[] = [];
    for (const [what, part, limit] of parts)
        await (
            limit === 'by steps'
                ? Promise.resolve().then(part)
                : within(what, Promise.resolve().then(part))
        ).catch((error) => failed.push(error));
    if (failed.length) throw failed[0];
});

interface Wallet {
    height: number;
    /** The wallet's word on the coinbase transactions it knows. */
    transactions: Record<string, { category: string; confirmations: number }>;
    /** The blocks of its chain, by height. */
    chain: Record<number, string>;
    /** Methods that fail, as they all do while it starts. */
    fails?: string[];
    down?: boolean;
    /** The questions it got while it was down, request by request. */
    dropped?: string[][];
    /** How it stops in the middle of the next questions. */
    stops?: 'says so in HTML' | 'breaks off';
    /** The payments it was asked for, and what it makes of the next one. */
    payments?: any[];
    paying?: 'refuses' | 'refuses, but has it' | 'no txid' | Wallet['stops'];
    /** A payment whose answer is lost was not made at all. */
    forgets?: boolean;
    /** What it has sent. */
    sent?: Array<{
        txid: string;
        amounts: Record<string, number>;
        confirmations?: number;
        abandoned?: boolean;
        /** The node did not take it: only the wallet has it. */
        stays?: boolean;
        time?: number;
        fee?: number;
    }>;
    /** The node takes none of the next payments, as when their fee is high. */
    keeps?: boolean;
    /** What it was given with sendrawtransaction, and what it makes of it. */
    given?: string[];
    takes?: (txid: string, fee: unknown) => object | undefined;
    /** What else happens before it answers. */
    meanwhile?: (method: string) => Promise<unknown>;
    /** As before 0.17: the wallet fields are in validateaddress. */
    old?: boolean;
    /** The addresses that it writes in another way than the miner. */
    writes?: Record<string, string>;
    /** What it does not take for an address. */
    noAddress?: string[];
    /** What it has. */
    funds?: number;
    /** How many of the next payments are too much for it, with their fee. */
    short?: number;
}

/** What sendmany says to these addresses before it looks at anything else. */
function refusal({ noAddress, writes }: Wallet, amounts: object) {
    const known = new Set<string>();
    for (const address of Object.keys(amounts)) {
        if (noAddress?.includes(address))
            return { code: -5, message: `Invalid address: ${address}` };
        const name = writes?.[address] ?? address;
        if (known.has(name))
            return { code: -8, message: `duplicated address: ${address}` };
        known.add(name);
    }
}

function startWallet(wallet: Wallet) {
    const answer = (method: string, [param, fee]: any[]): any => {
        if (wallet.fails?.includes(method))
            return { code: -28, message: 'Loading wallet...' };
        switch (method) {
            case 'listunspent':
                return [{ address: ADDRESS, amount: wallet.funds ?? 500 }];
            case 'getaddressinfo':
                if (wallet.old) break;
                return { ismine: true };
            case 'validateaddress':
                if (wallet.noAddress?.includes(param))
                    return { isvalid: false };
                return {
                    isvalid: true,
                    address: wallet.writes?.[param] ?? param,
                    ...(wallet.old && { ismine: true })
                };
            case 'getblockcount':
                return wallet.height;
            case 'getblockhash':
                return param > wallet.height || param < 0
                    ? { code: -8, message: 'Block height out of range' }
                    : (wallet.chain[param] ?? `block ${param}`);
            case 'listsinceblock': {
                // all that is not in the chain up to that block
                const since = Number(String(param).split(' ')[1]);
                assert.ok(Number.isInteger(since), `no such block: ${param}`);
                const transactions = (wallet.sent ?? [])
                    .filter(
                        ({ confirmations: n = 0 }) =>
                            n <= 0 || wallet.height - n + 1 > since
                    )
                    .flatMap(({ amounts, confirmations = 0, ...rest }) =>
                        Object.entries(amounts).flatMap(([address, amount]) => {
                            const time = Math.floor(Date.now() / 1000);
                            const entry = { address, confirmations, time };
                            // the address is the wallet's own
                            return [
                                { category: 'send', amount: -amount },
                                { category: 'receive', amount }
                            ].map((part) => ({ ...entry, ...part, ...rest }));
                        })
                    );
                return { transactions, lastblock: 'the last' };
            }
            case 'getblock':
                return Object.values(wallet.chain).includes(param)
                    ? { hash: param, height: ROUND, confirmations: 1 }
                    : { code: -5, message: 'Block not found' };
            case 'getrawmempool':
                return (wallet.sent ?? [])
                    .filter((tx) => !tx.confirmations && !tx.stays)
                    .map(({ txid }) => txid);
            case 'sendrawtransaction': {
                const tx = wallet.sent!.find(
                    ({ txid }) => param === `hex of ${txid}`
                )!;
                const refused = wallet.takes?.(tx.txid, fee);
                if (refused) return refused;
                (wallet.given ??= []).push(tx.txid);
                tx.stays = false;
                return tx.txid;
            }
            case 'gettransaction': {
                const sent = wallet.sent?.find(({ txid }) => txid === param);
                if (sent) {
                    const { confirmations = 0, fee = -0.12 } = sent;
                    const { amounts, abandoned } = sent;
                    const details = Object.values(amounts).flatMap((amount) => [
                        { category: 'send', amount: -amount, abandoned },
                        { category: 'receive', amount }
                    ]);
                    return {
                        confirmations,
                        hex: `hex of ${param}`,
                        fee,
                        details
                    };
                }
                const known = wallet.transactions[param];
                if (!known) return { code: -5, message: 'Invalid or non...' };
                const { category, confirmations } = known;
                const details = [{ address: ADDRESS, category, amount: 50 }];
                return { confirmations, details };
            }
            case 'sendmany': {
                const refused = refusal(wallet, fee);
                if (refused) return refused;
                if (wallet.short) {
                    wallet.short--;
                    // as the processor reads it
                    return { code: -6, message: 'insufficient funds' };
                }
                if (wallet.paying === 'no txid') return null;
                // as before 0.13
                if (wallet.paying === 'refuses, but has it')
                    return { code: -4, message: 'Transaction commit failed' };
                return wallet.paying
                    ? { code: -4, message: 'Transaction too large' }
                    : wallet.sent!.at(-1)!.txid;
            }
        }
        return { code: -32601, message: 'Method not found' };
    };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', async () => {
            const asked = JSON.parse(body);
            await wallet.meanwhile?.(asked.method);
            if (wallet.down) {
                const methods = [asked].flat().map((one: any) => one.method);
                (wallet.dropped ??= []).push(methods);
                return req.socket.destroy();
            }
            let { stops } = wallet;
            if (asked.method === 'sendmany') {
                (wallet.payments ??= []).push(asked.params[1]);
                const { paying } = wallet;
                if (paying === 'says so in HTML' || paying === 'breaks off')
                    stops = paying;
                if (
                    !refusal(wallet, asked.params[1]) &&
                    !wallet.short &&
                    (stops || paying === 'no txid'
                        ? !wallet.forgets
                        : !paying || paying === 'refuses, but has it')
                )
                    (wallet.sent ??= []).push({
                        txid: `payment ${wallet.payments!.length}`,
                        amounts: asked.params[1],
                        stays: wallet.keeps
                    });
            }
            if (stops === 'says so in HTML')
                return void res.writeHead(503).end('<html>Unavailable</html>');
            if (stops) {
                res.writeHead(200, { 'Content-Length': 999 }).write('{"res');
                return void real.setTimeout(() => req.socket.destroy(), 5);
            }
            // The number of decimals tells the processor the coin's precision
            if (asked.method === 'getbalance')
                return res.end('{"result":500.00000000,"error":null,"id":1}');
            const one = ({ id, method, params }: any) => {
                const result = answer(method, params);
                return result?.code
                    ? { id, result: null, error: result }
                    : { id, result, error: null };
            };
            res.end(
                JSON.stringify(
                    Array.isArray(asked) ? asked.map(one) : one(asked)
                )
            );
        });
    });
    wallets.push(server);
    return new Promise<number>((resolve) =>
        server.listen(0, HOST, () =>
            resolve((server.address() as net.AddressInfo).port)
        )
    );
}

let coins = 0;
async function payments(wallet: Wallet, blocks: string[], options: any = {}) {
    const coin = `${RUN}_${++coins}`;
    for (const hash of blocks)
        await redis.sAdd(
            `${coin}:blocksPending`,
            [hash, `tx of ${hash}`, ROUND, MINER, 1700000000000].join(':')
        );
    await redis.hSet(`${coin}:shares:round${ROUND}`, MINER, '7');

    const logs: string[] = [];
    const log =
        (severity: string) =>
        (...args: any[]) =>
            logs.push(`${severity} ${args.join(' ')}`);
    /** A new payment process: the one before makes no more runs. */
    const start = async (port: number, redisPort = PORT) => {
        process.env.pools = JSON.stringify({
            [coin]: {
                coin: { name: coin, symbol: 'PAY', algorithm: 'sha256' },
                address: ADDRESS,
                redis: { host: REDIS_HOST, port: redisPort },
                paymentProcessing: {
                    enabled: true,
                    paymentInterval: INTERVAL,
                    minimumPayment: 1000, // credits only: nothing is sent
                    minConf: 101,
                    daemon: { host: HOST, port, user: 'u', password: 'p' },
                    ...options
                }
            }
        });
        nextRun = nextTry = undefined;
        setupPayments({
            debug: log('debug'),
            warning: log('warning'),
            error: log('error'),
            special: log('special')
        } as any);
        await until(
            'the first run or try is planned',
            () => nextRun || nextTry
        );
    };
    const port = await startWallet(wallet);
    await start(port, options.redisPort);

    const blocksIn = async (kind: string) =>
        (await redis.sMembers(`${coin}:blocks${kind}`))
            .map((entry: string) => entry.split(':')[0])
            .sort();
    return {
        coin,
        port,
        logs,
        start,
        async tryAgain() {
            const again = nextTry!;
            nextTry = undefined;
            again();
            await until('a run or try is planned', () => nextRun || nextTry);
        },
        async run() {
            const run = nextRun!;
            nextRun = undefined;
            run();
            await until('the next run is planned', () => nextRun, 5000);
        },
        /** The records of the payments; none may still be on its way. */
        async records() {
            assert.equal(await redis.exists(`${coin}:paymentSending`), 0);
            return (await redis.zRange(`${coin}:payments`, 0, -1)).map(
                (record: string) => JSON.parse(record)
            );
        },
        async books() {
            return {
                pending: await blocksIn('Pending'),
                confirmed: await blocksIn('Confirmed'),
                kicked: await blocksIn('Kicked'),
                duplicate: await blocksIn('Duplicate'),
                round: await redis.hGet(`${coin}:shares:round${ROUND}`, MINER),
                current: await redis.hGet(`${coin}:shares:roundCurrent`, MINER),
                balance: await redis.hGet(`${coin}:balances`, MINER),
                paid: await redis.hGet(`${coin}:payouts`, MINER)
            };
        }
    };
}

const books = {
    pending: [] as string[],
    confirmed: [] as string[],
    kicked: [] as string[],
    duplicate: [] as string[],
    round: null as string | null,
    current: null as string | null,
    balance: null as string | null,
    paid: null as string | null
};
const waiting = { ...books, pending: ['ours'], round: '7' };

test('a block that the payment daemon has not got yet waits, and is credited', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { height: ROUND - 5, transactions: {}, chain: {} };
    const p = await payments(wallet, ['ours']);
    await p.run();
    assert.deepEqual(await p.books(), waiting);

    wallet.height = ROUND + 120;
    wallet.chain[ROUND] = 'ours';
    wallet.transactions['tx of ours'] = {
        category: 'generate',
        confirmations: 121
    };
    await p.run();
    assert.deepEqual(await p.books(), {
        ...books,
        confirmed: ['ours'],
        balance: '49.9996' // less the fee of the payout
    });
});

test('an orphan, or a block nobody knows, is given up when the chain is 100 blocks further', async (t) => {
    if (!available) return t.skip('no redis');
    const orphan = { category: 'orphan', confirmations: 0 };
    for (const known of [true, false]) {
        const wallet: Wallet = {
            height: ROUND + 99,
            transactions: known ? { 'tx of ours': orphan } : {},
            chain: {}
        };
        const p = await payments(wallet, ['ours']);
        await p.run();
        assert.deepEqual(await p.books(), waiting);

        wallet.height += 1;
        await p.run();
        assert.deepEqual(await p.books(), {
            ...books,
            kicked: ['ours'],
            current: '7' // its shares count in the round of now
        });
    }
});

test('a block that is on the chain is never given up, whatever the wallet says', async (t) => {
    if (!available) return t.skip('no redis');
    const p = await payments(
        { height: ROUND + 500, transactions: {}, chain: { [ROUND]: 'ours' } },
        ['ours']
    );
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    assert.equal(
        p.logs.filter((l) => l.includes('the wallet does not know its reward'))
            .length,
        1
    );
});

test('two blocks of one height: the wrong one is found when the chain is 100 blocks further', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { height: ROUND - 5, transactions: {}, chain: {} };
    const p = await payments(wallet, ['ours', 'stale']);
    const both = { ...waiting, pending: ['ours', 'stale'] };
    await p.run();
    assert.deepEqual(await p.books(), both);

    wallet.chain[ROUND] = 'ours';
    wallet.height = ROUND + 99;
    await p.run();
    assert.deepEqual(await p.books(), both);

    wallet.height = ROUND + 100;
    await p.run();
    assert.deepEqual(await p.books(), { ...waiting, duplicate: ['stale'] });
});

test('two blocks of one height, and neither is on the chain: the round goes back to the miners, once', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = {
        height: ROUND + 100,
        transactions: {},
        chain: { [ROUND]: 'of another pool' }
    };
    const p = await payments(wallet, ['ours', 'ours too']);
    for (let i = 0; i < 2; i++) {
        await p.run();
        const { kicked, duplicate, ...rest } = await p.books();
        assert.deepEqual([...kicked, ...duplicate].sort(), [
            'ours',
            'ours too'
        ]);
        assert.equal(kicked.length, 1);
        assert.deepEqual(
            { ...rest, kicked: [], duplicate: [] },
            { ...books, current: '7' }
        );
    }
});

test('the payment daemon fails at any question: nothing changes, and the next run comes', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = {
        height: ROUND + 500,
        transactions: {
            'tx of ours': { category: 'generate', confirmations: 501 }
        },
        chain: { [ROUND]: 'ours' }
    };
    const p = await payments(wallet, ['ours']);
    for (const method of [
        'getblockcount',
        'getblockhash',
        'gettransaction',
        'listunspent'
    ]) {
        wallet.fails = [method];
        wallet.transactions['tx of ours'].category =
            method === 'getblockhash' || method === 'getblockcount'
                ? 'orphan'
                : 'generate';
        await p.run();
        assert.deepEqual(await p.books(), waiting, method);
    }
    wallet.fails = [];
    await p.run();
    assert.deepEqual((await p.books()).confirmed, ['ours']);
});

for (const stops of ['says so in HTML', 'breaks off'] as const) {
    test(`the payment daemon is stopped during a run, and ${stops}: the next run comes`, async (t) => {
        if (!available) return t.skip('no redis');
        const wallet: Wallet = {
            height: ROUND + 500,
            transactions: {
                'tx of ours': { category: 'generate', confirmations: 501 }
            },
            chain: { [ROUND]: 'ours' }
        };
        const p = await payments(wallet, ['ours']);
        wallet.stops = stops;
        await p.run();
        assert.deepEqual(await p.books(), waiting);
        wallet.stops = undefined;
        await p.run();
        assert.deepEqual((await p.books()).confirmed, ['ours']);
    });
}

const mature = (): Wallet => ({
    height: ROUND + 120,
    transactions: {
        'tx of ours': { category: 'generate', confirmations: 121 }
    },
    chain: { [ROUND]: 'ours' }
});
const pplns = { paymentMode: 'pplns', pplns: { n: 2 } };
test('PPLNS: a block is split by the window of its share log, however long that is', async (t) => {
    if (!available) return t.skip('no redis');
    const p = await payments(mature(), ['ours'], pplns);
    const [a, b, older] = ['a', 'b', 'older'].map((rig) => `${ADDRESS}.${rig}`);
    await redis.hSet(`${p.coin}:stats`, 'networkDiff', '1500');
    // newest first: the window is 3000 of these 9000 shares
    await redis.rPush(`${p.coin}:shares:pplnsRound${ROUND}`, [
        ...Array(2250).fill(`${a}:1`),
        ...Array(750).fill(`${b}:1`),
        ...Array(6000).fill(`${older}:1`)
    ]);
    await p.run();
    assert.deepEqual((await p.books()).confirmed, ['ours']);
    assert.deepEqual(
        { ...(await redis.hGetAll(`${p.coin}:balances`)) },
        { [a]: '37.4997', [b]: '12.4999' }
    );
});
test('PPLNS: while a window cannot be read, nothing is done: the round shares would split the block in another way', async (t) => {
    if (!available) return t.skip('no redis');
    const p = await payments(mature(), ['ours'], pplns);
    const window = `${p.coin}:shares:pplnsRound${ROUND}`;
    await redis.hSet(`${p.coin}:stats`, 'networkDiff', '1500');
    await redis.set(window, 'not a list');
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    assert.ok(
        p.logs.some(
            (l) =>
                l.includes('nothing is done in this run') && l.includes(window)
        )
    );
    await redis.del(window);
    await redis.rPush(window, `${ADDRESS}.a:1`);
    await p.run();
    assert.deepEqual(
        { ...(await redis.hGetAll(`${p.coin}:balances`)) },
        { [`${ADDRESS}.a`]: '49.9996' }
    );
});
test('PPLNS: a block without a window, as one found before PPLNS was set, is split by its round shares', async (t) => {
    if (!available) return t.skip('no redis');
    const p = await payments(mature(), ['ours'], pplns);
    await redis.hSet(`${p.coin}:stats`, 'networkDiff', '1500');
    await p.run();
    assert.deepEqual(await p.books(), {
        ...books,
        confirmed: ['ours'],
        balance: '49.9996'
    });
    assert.ok(p.logs.some((l) => l.includes('falling back to round shares')));
});
test('the payments that the daemon refuses are tried again, and then they are in the books', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), paying: 'refuses' };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    wallet.paying = undefined;
    await p.run();
    assert.deepEqual(await p.books(), {
        ...books,
        confirmed: ['ours'],
        paid: '49.9996'
    });
    await p.run();
    assert.deepEqual(wallet.payments, [
        { [ADDRESS]: 49.9996 },
        { [ADDRESS]: 49.9996 }
    ]);
});
test('a name that is no address keeps its balance, and the others are paid', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), noAddress: ['nobody'] };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    const key = (name: string) => `${p.coin}:${name}`;
    // no address at all, no name, and what is as long as the hash of a key
    const odd = { 'nobody.rig': '5', '': '3', ['zz'.repeat(20)]: '2' };
    await redis.hSet(key('balances'), odd);
    // the daemon does not say what an address is: nothing is paid, or lost
    wallet.fails = ['validateaddress'];
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    assert.equal(await redis.hGet(key('stats'), 'lastPaymentRun'), null);
    wallet.fails = [];
    const before = Date.now();
    await p.run();
    assert.deepEqual(await p.books(), paidOnce);
    const all = { [ADDRESS]: 49.9996, nobody: 5 };
    assert.deepEqual(wallet.payments, [all, all, { [ADDRESS]: 49.9996 }]);
    assert.deepEqual((await p.records())[0].amounts, { [ADDRESS]: 49.9996 });
    assert.deepEqual({ ...(await redis.hGetAll(key('balances'))) }, odd);
    assert.deepEqual(
        { ...(await redis.hGetAll(key('payouts'))) },
        { [MINER]: '49.9996' }
    );
    assert.ok(
        Number(await redis.hGet(key('stats'), 'lastPaymentRun')) >= before
    );
    // the next runs hold nobody up for it
    await p.run();
    assert.deepEqual({ ...(await redis.hGetAll(key('balances'))) }, odd);
    assert.equal((await p.records()).length, 1);
});
test('one address in two spellings is paid once, what both have', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), writes: { COIN1Q: 'coin1q' } };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    const key = (name: string) => `${p.coin}:${name}`;
    await redis.hSet(key('balances'), { 'COIN1Q.a': '2', 'coin1q.b': '3' });
    await p.run();
    assert.deepEqual(wallet.payments, [
        { [ADDRESS]: 49.9996, COIN1Q: 2, coin1q: 3 },
        { [ADDRESS]: 49.9996, coin1q: 5 }
    ]);
    assert.deepEqual((await p.records())[0].amounts, {
        [ADDRESS]: 49.9996,
        coin1q: 5
    });
    assert.deepEqual(
        { ...(await redis.hGetAll(key('payouts'))) },
        { [MINER]: '49.9996', 'COIN1Q.a': '2', 'coin1q.b': '3' }
    );
});
test('once a payment was refused, an address counts with all its spellings, also below the minimum', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = {
        ...mature(),
        noAddress: ['nobody'],
        writes: { COIN1Q: 'coin1q' }
    };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    const key = (name: string) => `${p.coin}:${name}`;
    await redis.hSet(key('balances'), {
        'nobody.rig': '5',
        'COIN1Q.a': '0.6',
        'coin1q.b': '0.7'
    });
    await p.run();
    assert.deepEqual(wallet.payments, [
        { [ADDRESS]: 49.9996, nobody: 5 },
        { [ADDRESS]: 49.9996, coin1q: 1.3 }
    ]);
    assert.deepEqual(
        { ...(await redis.hGetAll(key('balances'))) },
        { 'nobody.rig': '5', 'COIN1Q.a': '0', 'coin1q.b': '0' }
    );
});
test('a debt counts against every spelling of its address, before anything is sent', async (t) => {
    if (!available) return t.skip('no redis');
    for (const [credit, debt] of [
        ['COIN1Q.a', 'coin1q'],
        ['coin1q.a', 'COIN1Q']
    ]) {
        const wallet: Wallet = { ...mature(), writes: { COIN1Q: 'coin1q' } };
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        const key = (name: string) => `${p.coin}:${name}`;
        await redis.hSet(key('balances'), { [credit]: '5', [debt]: '-3' });
        await p.run();
        assert.deepEqual(wallet.payments, [{ [ADDRESS]: 49.9996, coin1q: 2 }]);
        assert.deepEqual(
            { ...(await redis.hGetAll(key('balances'))) },
            { [credit]: '0', [debt]: '0' }
        );
    }
});
test('a payment gets smaller up to four times, however often it was refused for a name', async (t) => {
    if (!available) return t.skip('no redis');
    for (const [short, paidAtLast] of [
        [4, true],
        [5, false]
    ] as const) {
        const wallet: Wallet = { ...mature(), noAddress: ['nobody'], short };
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        await redis.hSet(`${p.coin}:balances`, 'nobody.rig', '5');
        await p.run();
        assert.equal(wallet.payments!.length, 6);
        assert.deepEqual(wallet.payments!.at(-1), { [ADDRESS]: 49.7996016 });
        const { paid, confirmed } = await p.books();
        assert.deepEqual(
            [paid, confirmed],
            paidAtLast ? ['49.7996016', ['ours']] : [null, []]
        );
    }
});
test('who is below the minimum once less is paid keeps the whole reward', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), short: 1 };
    const p = await payments(wallet, ['ours'], { minimumPayment: 49.9996 });
    await p.run();
    assert.equal(wallet.payments!.length, 1);
    assert.deepEqual(await p.books(), {
        ...books,
        confirmed: ['ours'],
        balance: '49.9996'
    });
});
test('a wallet that has just what it owes cannot pay the fee: the run is not done', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), funds: 49.9996 };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    const done = () => redis.hGet(`${p.coin}:stats`, 'lastPaymentRun');
    await p.run();
    assert.equal(wallet.payments, undefined);
    assert.deepEqual(await p.books(), waiting);
    assert.ok(p.logs.some((l) => /^error.*Insufficient funds \(49/.test(l)));
    assert.equal(await done(), null);
    wallet.funds = 50;
    await p.run();
    assert.deepEqual(await p.books(), paidOnce);
    assert.ok(await done());
    // nothing is owed: that is no want of funds
    wallet.funds = 0;
    p.logs.length = 0;
    await redis.del(`${p.coin}:stats`);
    await p.run();
    assert.ok(await done());
    assert.deepEqual(
        p.logs.filter((l) => l.startsWith('error')),
        []
    );
});
test('a payment that was booked by hand is a debt: the address is paid what it earns beyond it', async (t) => {
    if (!available) return t.skip('no redis');
    // The rig earns 49.9996. A debt on the address is read before its entry.
    const cases: Array<{
        booked: number;
        on: string;
        short?: number;
        sent?: object[];
        balances: object;
        payouts: object;
        total: string;
    }> = [
        {
            booked: 30,
            on: ADDRESS,
            sent: [{ [ADDRESS]: 19.9996 }],
            balances: { [ADDRESS]: '0' },
            payouts: { [ADDRESS]: '0', [MINER]: '49.9996' },
            total: '49.9996'
        },
        {
            // on the entry that earns
            booked: 30,
            on: MINER,
            sent: [{ [ADDRESS]: 19.9996 }],
            balances: { [MINER]: '0' },
            payouts: { [MINER]: '49.9996' },
            total: '49.9996'
        },
        {
            // 0.1 % of the reward is withheld, not of the debt
            booked: 30,
            on: ADDRESS,
            short: 1,
            sent: [{ [ADDRESS]: 19.9996 }, { [ADDRESS]: 19.9496004 }],
            balances: { [ADDRESS]: '0' },
            payouts: { [ADDRESS]: '0', [MINER]: '49.9496004' },
            total: '49.9496004'
        },
        {
            // what is left is below the minimum: nothing is sent
            booked: 49.9,
            on: ADDRESS,
            balances: { [ADDRESS]: '-49.9', [MINER]: '49.9996' },
            payouts: { [ADDRESS]: '49.9' },
            total: '49.9'
        }
    ];
    for (const { booked, on, short, sent, ...after } of cases) {
        const wallet: Wallet = { ...mature(), short };
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        const key = (name: string) => `${p.coin}:${name}`;
        // as in docs/guide.md
        await redis
            .multi()
            .hIncrByFloat(key('balances'), on, -booked)
            .hIncrByFloat(key('payouts'), on, booked)
            .hIncrByFloat(key('stats'), 'totalPaid', booked)
            .exec();
        await p.run();
        assert.deepEqual(wallet.payments, sent);
        assert.deepEqual(
            {
                balances: { ...(await redis.hGetAll(key('balances'))) },
                payouts: { ...(await redis.hGetAll(key('payouts'))) },
                total: await redis.hGet(key('stats'), 'totalPaid')
            },
            after
        );
        assert.deepEqual((await p.books()).confirmed, ['ours']);
    }
});
const paidOnce = { ...books, confirmed: ['ours'], paid: '49.9996' };

// What a daemon says to the highest fee rate of sendrawtransaction.
const since019 = (_: string, fee: unknown) =>
    fee === 0 ? undefined : { code: -26, message: 'absurdly-high-fee' };
const before019 = (_: string, fee: unknown) =>
    typeof fee === 'number'
        ? { code: -3, message: 'Expected type bool, got number' }
        : fee === true
          ? undefined
          : { code: -26, message: 'absurdly-high-fee' };
const withoutLimit = (_: string, fee: unknown) =>
    fee === undefined ? undefined : { code: -1, message: 'sendrawtransaction' };
for (const takes of [since019, before019, withoutLimit])
    test(`a payment that the node does not take goes out in the same run, with any fee (${takes.name})`, async (t) => {
        if (!available) return t.skip('no redis');
        const wallet: Wallet = { ...mature(), keeps: true, takes };
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        for (let i = 0; i < 2; i++) {
            await p.run();
            assert.deepEqual(await p.books(), paidOnce);
            assert.deepEqual(wallet.given, ['payment 1']);
        }
        assert.equal(wallet.payments!.length, 1);
        assert.deepEqual(
            p.logs.filter((l) => l.startsWith('error')),
            []
        );
    });

test('only payments that the books have, and neither a block nor the node, are sent again', async (t) => {
    if (!available) return t.skip('no redis');
    const now = Math.floor(Date.now() / 1000);
    const amounts = { [ADDRESS]: 6, another: 4 };
    const cases: Array<[object, 'goes out' | 'is left' | 'is told']> = [
        [{ time: now }, 'goes out'],
        [{ time: now - 200 * 86400 }, 'goes out'],
        // the clocks of the wallet and of the pool differ
        [{ time: now - 86400, booked: -7200 }, 'goes out'],
        [{ time: now - 86300, booked: 7200 }, 'goes out'],
        // put in the books by hand, days later
        [{ time: now - 7 * 86400, booked: 5 * 86400 }, 'goes out'],
        [{ time: now - 60, fee: -0.1 }, 'goes out'],
        [{ time: now - 50, fee: -0.1001 }, 'is told'],
        [{ time: now, booked: null }, 'is left'],
        [{ time: now, stays: false }, 'is left'],
        [{ time: now, abandoned: true }, 'is left'],
        [{ time: now, confirmations: 1 }, 'is left'],
        [{ time: now, confirmations: -1 }, 'is left']
    ];
    const wallet: Wallet = { ...mature(), takes: since019, sent: [] };
    const p = await payments(wallet, []);
    for (const [i, [{ booked = 0, ...tx }]] of (cases as any).entries()) {
        const txid = `tx ${i}.`;
        wallet.sent!.push({ txid, amounts, stays: true, fee: -0.05, ...tx });
        const time = (tx.time + booked) * 1000;
        if (booked !== null)
            await redis.zAdd(`${p.coin}:payments`, {
                score: time,
                value: JSON.stringify(
                    { time, txid, paid: 10 },
                    null,
                    booked > 86400 ? 1 : 0 // by hand, with spaces
                )
            });
    }
    const all = (what: string) =>
        cases.flatMap(([tx, then], i) =>
            then === what ? [{ ...(tx as any), txid: `tx ${i}.` }] : []
        );
    for (let i = 0; i < 2; i++) {
        await p.run();
        // the oldest first
        assert.deepEqual(
            wallet.given,
            all('goes out')
                .sort((a, b) => a.time - b.time)
                .map(({ txid }) => txid)
        );
    }
    const told = p.logs.filter((l) => l.startsWith('error'));
    assert.equal(told.length, 2); // once in each run
    for (const line of told)
        assert.match(line, /tx 6\. .* its fee of -0\.1001 is more than 1 % of/);
});

test('a payment that the node refuses again is in the log, the others go out, and the next run tries it again', async (t) => {
    if (!available) return t.skip('no redis');
    const time = Date.now() - 3600000;
    const old = { txid: 'the old one', amounts: { [ADDRESS]: 100 } };
    const wallet: Wallet = {
        ...mature(),
        sent: [{ ...old, stays: true, time: time / 1000 }],
        keeps: true,
        takes: (txid, fee) =>
            since019(txid, fee) ??
            (txid === 'the old one'
                ? { code: -26, message: 'too-long-mempool-chain' }
                : undefined)
    };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    await redis.zAdd(`${p.coin}:payments`, {
        score: time,
        value: JSON.stringify({ time, txid: 'the old one', paid: 100 })
    });
    const done = () => redis.hGet(`${p.coin}:stats`, 'lastPaymentRun');
    for (let runs = 1; runs <= 2; runs++) {
        await p.run();
        assert.deepEqual(wallet.given, ['payment 1']);
        const told = p.logs.filter((l) => l.startsWith('error'));
        assert.equal(told.length, runs);
        assert.match(told.at(-1)!, /the old one is in the books.*too-long/);
        // whoever watches the payments hears of it
        assert.equal(await done(), null);
    }
    wallet.takes = since019;
    await p.run();
    assert.ok(await done());
    assert.deepEqual(wallet.given, ['payment 1', 'the old one']);
    assert.equal(wallet.payments!.length, 1);
});

test('the daemon fails while payments that did not go out are looked for: payments go on, and the next run looks again', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), keeps: true };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    for (const method of [
        'listsinceblock',
        'getrawmempool',
        'gettransaction',
        'sendrawtransaction'
    ]) {
        // not while the run makes the payment
        wallet.meanwhile = async (asked) => {
            if (asked === method) wallet.fails = [method];
        };
        wallet.paying = undefined;
        await p.run();
        assert.equal(wallet.given, undefined, method);
        assert.equal((await p.records()).length, 1, method);
        assert.ok(
            p.logs.some((l) => l.startsWith('error') && l.includes(method)),
            method
        );
        assert.equal(
            await redis.hGet(`${p.coin}:stats`, 'lastPaymentRun'),
            null,
            method
        );
        wallet.fails = wallet.meanwhile = undefined;
        p.logs.length = 0;
    }
    await p.run();
    assert.deepEqual(wallet.given, ['payment 1']);
    assert.deepEqual(await p.books(), paidOnce);
    assert.equal(wallet.payments!.length, 1);
});

for (const [what, meanwhile] of Object.entries({
    // it leaves the mempool
    'gets its block': { confirmations: 1 },
    // an operator has paid the miners in another way
    'is abandoned': { abandoned: true, stays: true }
}))
    test(`a payment that ${what} while it is looked for is not sent again`, async (t) => {
        if (!available) return t.skip('no redis');
        const wallet = mature();
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        wallet.meanwhile = async (method) => {
            // the wallet's list was read
            if (method === 'getrawmempool')
                Object.assign(wallet.sent![0], meanwhile);
        };
        await p.run();
        assert.deepEqual(await p.books(), paidOnce);
        assert.equal(wallet.given, undefined);
        assert.ok(!p.logs.some((l) => l.startsWith('error')));
    });

/** A payment of 49.9996 whose answer is lost. */
async function lostPayment(more: Partial<Wallet> = {}) {
    const wallet: Wallet = { ...mature(), paying: 'breaks off', ...more };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    assert.equal(wallet.payments!.length, 1);
    assert.ok(p.logs.some((l) => l.includes('may have been sent')));
    wallet.paying = undefined;
    return { wallet, p };
}
for (const paying of ['says so in HTML', 'breaks off', 'no txid'] as const)
    for (const next of ['the next run', 'a new process'])
        test(`the answer to the payments is lost (${paying}): ${next} finds them in the wallet, and they are in the books`, async (t) => {
            if (!available) return t.skip('no redis');
            const { wallet, p } = await lostPayment({ paying });
            if (next === 'a new process') await p.start(p.port);
            for (let i = 0; i < 2; i++) {
                await p.run();
                assert.deepEqual(await p.books(), paidOnce);
                assert.equal(wallet.payments!.length, 1);
            }
            const [{ time, ...record }, ...others] = await p.records();
            assert.ok(Math.abs(Date.now() - time) < 60000);
            assert.deepEqual(
                [record, others],
                [
                    {
                        txid: 'payment 1',
                        shares: 7,
                        paid: 49.9996,
                        miners: 1,
                        blocks: [ROUND],
                        amounts: { [ADDRESS]: 49.9996 },
                        balances: {},
                        work: { [ADDRESS]: 7 }
                    },
                    []
                ]
            );
            assert.equal(
                await redis.hGet(`${p.coin}:stats`, 'totalPaid'),
                '49.9996'
            );
        });

for (const fails of [[], ['listsinceblock']])
    test(`a payment that the daemon refuses after its wallet has taken it${fails.length ? ', and then it fails' : ''}: it is in the books, and not made again`, async (t) => {
        if (!available) return t.skip('no redis');
        const wallet: Wallet = { ...mature(), fails };
        wallet.paying = 'refuses, but has it';
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        await p.run();
        assert.deepEqual(await p.books(), fails.length ? waiting : paidOnce);
        wallet.fails = wallet.paying = undefined;
        await p.run();
        assert.deepEqual(await p.books(), paidOnce);
        assert.equal(wallet.payments!.length, 1);
        assert.deepEqual(
            (await p.records()).map(({ txid }: any) => txid),
            ['payment 1']
        );
    });

test('payments that the daemon has not made when it stopped are made again, 100 blocks later', async (t) => {
    if (!available) return t.skip('no redis');
    const { wallet, p } = await lostPayment({ forgets: true });
    wallet.height += 99;
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    assert.equal(wallet.payments!.length, 1);
    wallet.height += 1;
    await p.run();
    assert.deepEqual(await p.books(), paidOnce);
    assert.equal(wallet.payments!.length, 2);
    assert.deepEqual(
        (await p.records()).map(({ txid }: any) => txid),
        ['payment 2']
    );
});

test('nothing is paid while the daemon does not say how far it is', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), fails: ['getblockcount'] };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    await p.run();
    assert.deepEqual(await p.books(), waiting);
    assert.equal(wallet.payments, undefined);
    wallet.fails = [];
    await p.run();
    assert.deepEqual(await p.books(), paidOnce);
});

test('a payment is not taken for another one that pays the same', async (t) => {
    if (!available) return t.skip('no redis');
    const { wallet, p } = await lostPayment({ forgets: true });
    const amounts = { [ADDRESS]: 49.9996 };
    wallet.sent = [
        { txid: 'in the books', amounts },
        { txid: 'in conflict', amounts, confirmations: -1 },
        { txid: 'given up', amounts, abandoned: true },
        { txid: 'before that', amounts, confirmations: 101 },
        { txid: 'to another', amounts: { another: 49.9996 } }
    ];
    const anHourAgo = Date.now() - 3600000;
    await redis.zAdd(`${p.coin}:payments`, {
        score: anHourAgo,
        value: JSON.stringify({ time: anHourAgo, txid: 'in the books' })
    });
    await p.run();
    assert.deepEqual(await p.books(), waiting);

    // and it is known when the daemon writes the address in another way
    wallet.writes = { [ADDRESS]: 'the same' };
    wallet.sent.push({ txid: 'it', amounts: { 'the same': 49.9996 } });
    await p.run();
    assert.deepEqual(await p.books(), paidOnce);
    assert.equal(wallet.payments!.length, 1);
    assert.deepEqual(
        (await p.records()).map(({ txid }: any) => txid),
        ['in the books', 'it']
    );
});

/** What the guide has an operator do who has found the payment. */
async function nameIt(coin: string, txid: string) {
    const guide = await readFile(
        new URL('../docs/guide.md', import.meta.url),
        'utf8'
    );
    const [, script] = /redis-cli EVAL '([^']+)' 1 /.exec(guide)!;
    const key = `${coin}:paymentSending`;
    await redis.eval(script, { keys: [key], arguments: [txid] });
}

for (const settled of ['it is back', 'an operator has found the payment'])
    test(`with another payment daemon, payments wait for the wallet that was asked, until ${settled}`, async (t) => {
        if (!available) return t.skip('no redis');
        const { wallet, p } = await lostPayment();
        // it knows the block, but not the payment
        const other: Wallet = { ...mature(), height: ROUND + 500 };
        await p.start(await startWallet(other));
        await p.run();
        assert.deepEqual(await p.books(), waiting);
        assert.ok(
            p.logs.some((l) => l.includes(`wallet of ${HOST}:${p.port}`))
        );
        if (settled === 'it is back') await p.start(p.port);
        else {
            await nameIt(p.coin, 'a wrong one');
            await nameIt(p.coin, 'payment 1');
        }
        for (let i = 0; i < 2; i++) {
            await p.run();
            assert.deepEqual(await p.books(), paidOnce);
        }
        assert.deepEqual(
            (await p.records()).map(({ txid }: any) => txid),
            ['payment 1']
        );
        assert.equal(wallet.payments!.length, 1);
        assert.equal(other.payments, undefined);
    });

test('a transaction that pays only a part of it, or more: nothing is paid until an operator has looked', async (t) => {
    if (!available) return t.skip('no redis');
    // such as one whose other address the wallet takes for its own change
    for (const found of ['the payment', 'another one']) {
        const { wallet, p } = await lostPayment({ forgets: true });
        const amounts = { [ADDRESS]: 49.9996, another: 1 };
        wallet.sent = [{ txid: 'like it', amounts }];
        wallet.height += 100;
        await p.run();
        assert.deepEqual(await p.books(), waiting);
        assert.equal(wallet.payments!.length, 1);
        assert.ok(p.logs.some((l) => l.includes('like it')));

        if (found === 'the payment') await nameIt(p.coin, 'like it');
        else await redis.del(`${p.coin}:paymentSending`);
        await p.run();
        assert.deepEqual(await p.books(), paidOnce);
        assert.deepEqual(
            (await p.records()).map(({ txid }: any) => txid),
            [found === 'the payment' ? 'like it' : 'payment 2']
        );
    }
});

test('the daemon fails while the last payment is looked for: the next run looks again', async (t) => {
    if (!available) return t.skip('no redis');
    const { wallet, p } = await lostPayment();
    for (const method of ['getblockcount', 'getblockhash', 'listsinceblock']) {
        wallet.fails = [method];
        await p.run();
        assert.deepEqual(await p.books(), waiting, method);
    }
    wallet.fails = [];
    await p.run();
    assert.deepEqual(await p.books(), paidOnce);
    assert.equal(wallet.payments!.length, 1);
});

for (const written of [false, true])
    test(`Redis breaks off ${written ? 'after' : 'before'} the books of a payment are written: they are written once`, async (t) => {
        if (!available) return t.skip('no redis');
        const way = await brokenWay(
            { host: REDIS_HOST, port: PORT },
            'ZADD',
            written
        );
        ways.push(way);
        const wallet = mature();
        const p = await payments(wallet, ['ours'], {
            minimumPayment: 1,
            redisPort: way.port
        });
        for (let i = 0; i < 2; i++) {
            await p.run();
            assert.deepEqual(await p.books(), paidOnce);
        }
        assert.equal(way.broke(), true);
        assert.equal(wallet.payments!.length, 1);
        assert.equal((await p.records()).length, 1);
        assert.equal(
            await redis.hGet(`${p.coin}:stats`, 'totalPaid'),
            '49.9996'
        );
    });

test('what Redis is asked twice, as when its answer is lost, counts once', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet = mature();
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    // as the client for Sentinel does when it has to connect again
    const client = clients.at(-1);
    const send = client.sendCommand;
    let asked = 0;
    client.sendCommand = async (...args: any[]) => {
        asked++;
        await send.apply(client, args);
        return send.apply(client, args);
    };
    await p.run();
    assert.equal(asked, 2); // before the payment, and after it
    assert.deepEqual(await p.books(), paidOnce);
    assert.equal(wallet.payments!.length, 1);
    assert.equal((await p.records()).length, 1);
});

for (const its of ['is on its way', 'is in the books already'])
    test(`nothing is sent when the payment of another process for this coin ${its}`, async (t) => {
        if (!available) return t.skip('no redis');
        const wallet = mature();
        const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
        const key = `${p.coin}:paymentSending`;
        const value = '{"txid":"its payment"}';
        wallet.meanwhile = async (method) => {
            // this run has read the balances by now
            if (method !== 'listunspent') return;
            if (its === 'is on its way') await redis.set(key, value);
            else await redis.zAdd(`${p.coin}:payments`, { score: 1, value });
        };
        await p.run();
        assert.deepEqual(await p.books(), waiting);
        assert.equal(wallet.payments, undefined);
        assert.equal(
            await redis.get(key),
            its === 'is on its way' ? value : null
        );
        assert.ok(p.logs.some((l) => l.includes('another process pays')));
    });

test('the payment of another process stays when the daemon refuses ours', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet: Wallet = { ...mature(), paying: 'refuses' };
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    const key = `${p.coin}:paymentSending`;
    wallet.meanwhile = async (method) => {
        // it has settled ours, and goes on
        if (method === 'listsinceblock') await redis.set(key, 'its payment');
    };
    await p.run();
    assert.equal(wallet.payments!.length, 1);
    assert.equal(await redis.get(key), 'its payment');
});

test('a balance that is no number stops the payments until it is put right', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet = mature();
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    await redis.hSet(`${p.coin}:balances`, MINER, '1x');
    await p.run();
    assert.deepEqual(await p.books(), { ...waiting, balance: '1x' });
    assert.equal(wallet.payments, undefined);
    await redis.hSet(`${p.coin}:balances`, MINER, '1');
    await p.run();
    assert.deepEqual(wallet.payments, [{ [ADDRESS]: 50.9996 }]);
    assert.equal((await p.books()).balance, '0');
});

test('a part of the books that Redis refuses is in the log, and the payment is not made again', async (t) => {
    if (!available) return t.skip('no redis');
    const wallet = mature();
    const p = await payments(wallet, ['ours'], { minimumPayment: 1 });
    await redis.hSet(`${p.coin}:payouts`, MINER, 'x');
    for (let i = 0; i < 2; i++) {
        await p.run();
        assert.deepEqual(await p.books(), { ...paidOnce, paid: 'x' });
        assert.equal(wallet.payments!.length, 1);
    }
    assert.ok(
        p.logs.some((l) =>
            l.includes(`hincrbyfloat ${p.coin}:payouts ${MINER} 49.9996: ERR`)
        ),
        p.logs.join('\n')
    );
});

test('the payment daemon goes away during the check of two blocks: the next run comes, and does it', async (t) => {
    if (!available) return t.skip('no redis');
    // 100 blocks further: the check would find the wrong one now
    const wallet: Wallet = {
        height: ROUND + 100,
        transactions: {},
        chain: { [ROUND]: 'ours' }
    };
    const p = await payments(wallet, ['ours', 'stale']);
    wallet.down = true;
    await p.run();
    assert.deepEqual(wallet.dropped, [
        ['getblockcount', 'getblock', 'getblock'],
        ['getblockcount'] // are all payments out?
    ]);
    assert.deepEqual(await p.books(), {
        ...waiting,
        pending: ['ours', 'stale']
    });
    wallet.down = false;
    await p.run();
    assert.deepEqual(await p.books(), { ...waiting, duplicate: ['stale'] });
});

for (const old of [false, true]) {
    test(`the payment daemon${old ? ' (older than 0.17)' : ''} is away at the start: payments are set up when it is there`, async (t) => {
        if (!available) return t.skip('no redis');
        const wallet: Wallet = {
            height: ROUND + 120,
            transactions: {
                'tx of ours': { category: 'generate', confirmations: 121 }
            },
            chain: { [ROUND]: 'ours' },
            old,
            down: true
        };
        const p = await payments(wallet, ['ours']);
        const ready = () =>
            p.logs.filter((l) => l.includes('Payment processing setup with'))
                .length;
        assert.deepEqual([!!nextRun, ready()], [false, 0]);
        wallet.down = false;
        wallet.fails = [
            'getaddressinfo',
            'validateaddress',
            'getbalance',
            'listunspent'
        ];
        await p.tryAgain();
        assert.deepEqual([!!nextRun, ready()], [false, 0]);
        wallet.fails = [];
        await p.tryAgain();
        assert.deepEqual([!!nextRun, ready()], [true, 1]);
        await p.run();
        assert.deepEqual((await p.books()).confirmed, ['ours']);
    });
}
