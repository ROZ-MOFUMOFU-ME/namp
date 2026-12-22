import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import { createClient } from 'redis';

import setupEthashPayments, {
    coinsToWei,
    weiToCoins,
    splitReward,
    rewardWeiForHeight,
    parseRewardRecipients,
    percentOfWei
} from '../src/ethashPaymentProcessor.ts';
import { brokenWay } from './helpers/brokenRedis.ts';

/*
 * Ethash payment processing: the open-ethereum-pool model — resolve each
 * pending candidate against the chain (canonical / uncle / orphan), credit
 * balances in wei, pay out with a transaction that the node signs first.
 *
 * Real Redis on REDIS_TEST_PORT (default 6399, skipped when absent, CI runs
 * one); the chain side is a mock geth answering the exact RPCs the processor
 * makes. Money math is exercised in wei: a float cannot hold these values,
 * which is the reason the module keeps BigInt end to end.
 */

const PORT = Number(process.env.REDIS_TEST_PORT || 6399);
const HOST = process.env.REDIS_TEST_HOST || '127.0.0.1';
const COIN = 'ethpaytest';
const POOL_ADDRESS = '0x' + 'aa'.repeat(20);
const WALLET_A = '0x' + 'bb'.repeat(20);
const WALLET_B = '0x' + 'cc'.repeat(20);
const NONCE = '0x0102030405060708';

let redis: any;
let available = false;

async function clearCoinKeys() {
    const keys = await redis.keys(`${COIN}:*`);
    if (keys.length) await redis.del(keys);
}

const silentLogger: any = {
    debug: () => {},
    warning: () => {},
    error: () => {},
    special: () => {}
};

interface ChainState {
    height: number;
    blocks: Record<number, any>;
    uncles: Record<string, any>;
    receipts: Record<string, any>;
    /** The transactions that the node took. */
    sent: any[];
    unlockCalls: any[];
    unlockAccepts: boolean;
    /** The raw transactions that it was asked to send, taken or not. */
    asked?: string[];
    /** What becomes of the answer to eth_sendRawTransaction. */
    payout?: 'refused' | 'broken off' | 'not JSON' | 'already known';
    /** A transaction whose answer is lost did not get in. */
    forgets?: boolean;
    /** After such an answer it goes away, until `down` is taken back. */
    stops?: boolean;
    down?: boolean;
    /** Methods that fail, as while the node is busy. */
    fails?: string[];
    /** The nonces below are used: since that height. */
    used?: { nonce: number; height: number };
    /** What else happens before it answers. */
    meanwhile?: (method: string) => Promise<unknown> | undefined;
}

const hashOf = (raw: string) =>
    '0xdd' + createHash('sha256').update(raw).digest('hex').slice(2);

function startMockGeth(state: ChainState): Promise<http.Server> {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
            if (state.down) return void req.socket.destroy();
            const call = JSON.parse(body);
            await state.meanwhile?.(call.method);
            let result: any = null;
            let error: any = null;
            switch (call.method) {
                case 'eth_blockNumber':
                    result = '0x' + state.height.toString(16);
                    break;
                case 'eth_getBlockByNumber': {
                    const number = parseInt(call.params[0], 16);
                    const other = {
                        number: call.params[0],
                        nonce: '0x0000000000000000',
                        difficulty: '0x64',
                        uncles: [],
                        transactions: []
                    };
                    result =
                        state.blocks[number] ??
                        (number <= state.height ? other : null);
                    break;
                }
                case 'eth_getUncleByBlockNumberAndIndex':
                    result =
                        state.uncles[
                            `${parseInt(call.params[0], 16)}:${parseInt(call.params[1], 16)}`
                        ] ?? null;
                    break;
                case 'eth_getTransactionReceipt':
                    result = state.receipts[call.params[0]] ?? null;
                    break;
                case 'personal_unlockAccount':
                    state.unlockCalls.push(call.params);
                    if (state.unlockAccepts) result = true;
                    else error = { code: -32000, message: 'could not decrypt' };
                    break;
                // The next ones as Gvbc and Ovbc answer them
                case 'eth_getTransactionCount': {
                    const [address, at] = call.params;
                    assert.equal(address, POOL_ADDRESS);
                    const { nonce = 0, height = 0 } = state.used ?? {};
                    const next = state.sent.map((tx) => tx.nonce + 1);
                    result = at === 'pending' ? Math.max(nonce, ...next) : 0;
                    if (parseInt(at, 16) >= height) result = nonce;
                    result = '0x' + result.toString(16);
                    break;
                }
                case 'eth_estimateGas':
                    result = '0x5208';
                    break;
                case 'eth_gasPrice':
                    result = '0x3b9aca00';
                    break;
                case 'eth_signTransaction': {
                    const [tx] = call.params;
                    for (const field of ['nonce', 'gas', 'gasPrice'])
                        assert.match(tx[field], /^0x[0-9a-f]+$/, field);
                    const raw =
                        '0x' + Buffer.from(JSON.stringify(tx)).toString('hex');
                    result = { raw, tx: { ...tx, hash: hashOf(raw) } };
                    break;
                }
                case 'eth_getTransactionByHash':
                    result =
                        state.sent.find((tx) => tx.hash === call.params[0]) ??
                        null;
                    break;
                case 'eth_sendRawTransaction': {
                    const [raw] = call.params;
                    (state.asked ??= []).push(raw);
                    const tx = JSON.parse(
                        Buffer.from(raw.slice(2), 'hex').toString()
                    );
                    tx.nonce = parseInt(tx.nonce, 16);
                    tx.hash = hashOf(raw);
                    const lost =
                        state.payout === 'not JSON' ||
                        state.payout === 'broken off';
                    if (state.payout === 'refused')
                        error = { code: -32000, message: 'insufficient funds' };
                    else if (state.sent.some((one) => one.hash === tx.hash))
                        error = { code: -32000, message: 'already known' };
                    else if (tx.nonce < (state.used?.nonce ?? 0))
                        error = { code: -32000, message: 'nonce too low' };
                    else if (!lost || !state.forgets) state.sent.push(tx);
                    if (lost || state.payout === 'already known')
                        state.down = state.stops;
                    if (state.payout === 'not JSON')
                        return void res.writeHead(503).end('<html>');
                    if (state.payout === 'broken off') {
                        res.writeHead(200, { 'Content-Length': 999 }).write(
                            '{'
                        );
                        return void setTimeout(() => req.socket.destroy(), 5);
                    }
                    // it was asked twice on the way
                    if (state.payout === 'already known')
                        error = { code: -32000, message: 'already known' };
                    if (!error) result = tx.hash;
                    break;
                }
                default:
                    error = { code: -32601, message: 'Method not found' };
            }
            if (state.fails?.includes(call.method)) result = 'busy';
            if (result === 'busy')
                error = { code: -32000, message: 'the node is busy' };
            if (result === 'busy' || result === 'missing') result = null;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
                JSON.stringify({ jsonrpc: '2.0', id: call.id, result, error })
            );
        });
    });
    return new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve(server))
    );
}

const cleanup: Array<() => Promise<void> | void> = [];

async function makeProcessor(
    state: ChainState,
    config: any = {},
    rewardRecipients: any = undefined,
    { redisPort = PORT, logger = silentLogger } = {}
) {
    const daemon = await startMockGeth(state);
    cleanup.push(() => {
        daemon.close();
    });
    const daemonPort = (daemon.address() as net.AddressInfo).port;

    // setupFinished fires synchronously, so capture the verdict in a flag.
    let setupOk: boolean | null = null;
    const processor: any = setupEthashPayments(
        logger,
        {
            coin: { name: COIN, symbol: 'VBC', algorithm: 'ethash' },
            address: POOL_ADDRESS,
            rewardRecipients,
            redis: { host: HOST, port: redisPort },
            daemons: [
                { host: '127.0.0.1', port: daemonPort, user: '', password: '' }
            ],
            paymentProcessing: {
                enabled: true,
                minConf: 10,
                blockReward: 2,
                minimumPayment: 0.5,
                paymentInterval: 3600,
                ...config
            }
        },
        (ok: boolean) => {
            setupOk = ok;
        }
    );
    cleanup.push(() => processor.stop());
    assert.equal(setupOk, true, 'setup must succeed');
    return processor;
}

/** A way to Redis that breaks off once, at that command. */
async function aBrokenWay(command: string, written: boolean) {
    const way = await brokenWay({ host: HOST, port: PORT }, command, written);
    cleanup.push(way.close);
    return way;
}

/** A pending entry the shareProcessor would have written for a found block. */
async function seedPendingBlock(
    height: number,
    shares: Record<string, number>
) {
    await redis.sAdd(
        `${COIN}:blocksPending`,
        `0xheaderhash:${NONCE}:${height}:${WALLET_A}.rig1:1234567890`
    );
    for (const worker of Object.keys(shares)) {
        await redis.hSet(
            `${COIN}:shares:round${height}`,
            worker,
            shares[worker]
        );
    }
}

before(async () => {
    redis = createClient({
        socket: { host: HOST, port: PORT, reconnectStrategy: false }
    });
    redis.on('error', () => {});
    try {
        await redis.connect();
        available = true;
        await clearCoinKeys();
    } catch {
        available = false;
    }
});

after(async () => {
    for (const fn of cleanup) await fn();
    if (available) await redis.quit().catch(() => {});
});

beforeEach(async () => {
    if (available) await clearCoinKeys();
});

test('wei conversion and reward splitting hold BigInt precision', () => {
    assert.equal(coinsToWei(2), 2n * 10n ** 18n);
    assert.equal(coinsToWei(0.5), 5n * 10n ** 17n);
    assert.equal(weiToCoins(15n * 10n ** 17n), 1.5);

    // 2 coins over shares 3:1 — the split must be exact in wei, not float-ish.
    const split = splitReward(2n * 10n ** 18n, { a: '3', b: '1' });
    assert.equal(split.a, 15n * 10n ** 17n);
    assert.equal(split.b, 5n * 10n ** 17n);

    assert.deepEqual(splitReward(10n ** 18n, {}), {});
    assert.deepEqual(splitReward(10n ** 18n, { a: '0' }), {});
});

test('fee parsing ignores anything that is not an address', () => {
    const FEE = '0x' + 'ee'.repeat(20);
    const parsed = parseRewardRecipients({
        [FEE]: 1.5,
        // What the shipped example carries, and what a typo looks like.
        _comment: 'Pool fee percentages by address',
        'not-an-address': 5,
        [('0x' + 'ff'.repeat(20)) as string]: 0
    });
    assert.deepEqual(parsed.recipients, [{ address: FEE, percent: 1.5 }]);
    assert.equal(parsed.total, 1.5, 'a zero percent recipient adds nothing');
    assert.deepEqual(parseRewardRecipients(undefined), {
        recipients: [],
        total: 0
    });
});

test('percentOfWei keeps fractional percentages exact in wei', () => {
    const oneCoin = 10n ** 18n;
    assert.equal(percentOfWei(oneCoin, 1), 10n ** 16n); // 1%
    assert.equal(percentOfWei(oneCoin, 0.5), 5n * 10n ** 15n); // 0.5%
    assert.equal(percentOfWei(oneCoin, 100), oneCoin);
    assert.equal(percentOfWei(oneCoin, 0), 0n);
    // The fee must never round up into the miners' share.
    assert.ok(percentOfWei(3n, 33.333333) <= 1n);
});

test('an immature candidate only updates its confirmation count', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 105, // 5 confirmations < minConf 10
        blocks: {},
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state);
    await seedPendingBlock(100, { [`${WALLET_A}.rig1`]: 3 });

    await processor.runOnce();

    assert.equal(
        await redis.sCard(`${COIN}:blocksPending`),
        1,
        'stays pending'
    );
    assert.equal(
        await redis.hGet(`${COIN}:blocksPendingConfirms`, '0xheaderhash'),
        '5'
    );
    assert.equal(await redis.exists(`${COIN}:balances`), 0, 'nothing credited');
});

test('a canonical block credits reward plus fees over the round', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: NONCE,
                uncles: [],
                transactions: [
                    { hash: '0xt1', gasPrice: '0x3b9aca00' } // 1 gwei
                ]
            }
        },
        uncles: {},
        receipts: {
            '0xt1': { gasUsed: '0x5208', effectiveGasPrice: null } // 21000 gas
        },
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state, { minimumPayment: 1000 });
    // Shares 3:1 between two wallets' rigs.
    await seedPendingBlock(100, {
        [`${WALLET_A}.rig1`]: 3,
        [`${WALLET_B}.rig2`]: 1
    });

    await processor.runOnce();

    // 2 VBC + 21000 * 1 gwei fees, split 3:1. Balances are persisted in
    // coins — the unit the whole portal reads — with wei-exact arithmetic
    // behind them.
    const fees = 21000n * 1000000000n;
    const total = 2n * 10n ** 18n + fees;
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        weiToCoins((total * 3n) / 4n)
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_B}.rig2`)),
        weiToCoins(total / 4n)
    );
    assert.equal(await redis.sCard(`${COIN}:blocksPending`), 0);
    assert.equal(await redis.sCard(`${COIN}:blocksConfirmed`), 1);
    assert.deepEqual(
        await redis.zRange(`${COIN}:blocksConfirmedRecent`, 0, -1),
        await redis.sMembers(`${COIN}:blocksConfirmed`),
        'the confirmed block is also filed in the index stats reads'
    );
    assert.equal(
        await redis.exists(`${COIN}:shares:round100`),
        0,
        'the round ledger is consumed'
    );
});

test('an uncle at depth 2 credits (8-2)/8 of the reward', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: '0xffffffffffffffff',
                uncles: [],
                transactions: []
            },
            102: {
                number: '0x66',
                nonce: '0x1111111111111111',
                uncles: ['0xu1'],
                transactions: []
            }
        },
        uncles: {
            '102:0': { number: '0x64', nonce: NONCE }
        },
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state, { minimumPayment: 1000 });
    await seedPendingBlock(100, { [`${WALLET_A}.rig1`]: 1 });

    await processor.runOnce();

    const uncleReward = (2n * 10n ** 18n * 6n) / 8n; // 1.5 coins
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        weiToCoins(uncleReward)
    );
    assert.equal(await redis.sCard(`${COIN}:blocksConfirmed`), 1);
});

test('an orphan returns its shares to the current round', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: '0xffffffffffffffff',
                uncles: [],
                transactions: []
            }
        },
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state);
    await seedPendingBlock(100, { [`${WALLET_A}.rig1`]: 2.5 });
    // The live round already has newer work in it.
    await redis.hSet(`${COIN}:shares:roundCurrent`, `${WALLET_A}.rig1`, 1);

    await processor.runOnce();

    assert.equal(await redis.exists(`${COIN}:balances`), 0, 'nothing credited');
    assert.equal(await redis.sCard(`${COIN}:blocksKicked`), 1);
    assert.equal(
        await redis.exists(`${COIN}:blocksConfirmedRecent`),
        0,
        'an orphan never reaches the confirmed index'
    );
    assert.equal(
        Number(
            await redis.hGet(`${COIN}:shares:roundCurrent`, `${WALLET_A}.rig1`)
        ),
        3.5,
        'orphaned shares merge back into the live round'
    );
});

const UNCLE_NONCE = '0x1122334455667788';
const ORPHAN_NONCE = '0x99aabbccddeeff00';

/** Height 100 holds a block of the pool, height 101 an uncle of it beside that. */
function blockAndUncle(): ChainState {
    const other = { nonce: '0x1111111111111111', transactions: [] };
    return {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: NONCE,
                difficulty: '0x64',
                uncles: [],
                transactions: [{ hash: '0xt1', gasPrice: '0x0' }]
            },
            101: {
                number: '0x65',
                difficulty: '0x64',
                uncles: ['0xu1'],
                ...other
            }
        },
        uncles: { '101:0': { number: '0x64', nonce: UNCLE_NONCE } },
        receipts: { '0xt1': { gasUsed: '0x5208', effectiveGasPrice: '0x0' } },
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
}

/** Pending blocks of the pool at height 100, in this order, with their round: 3 to 1. */
async function seedOneHeight(nonces: string[], window = false) {
    for (const [i, nonce] of nonces.entries()) {
        await redis.sAdd(
            `${COIN}:blocksPending`,
            `0xheader${i}:${nonce}:100:${WALLET_B}.rig2:1234567890`
        );
        await redis.hSet(`${COIN}:blocksPendingConfirms`, `0xheader${i}`, 9);
    }
    const round = { [`${WALLET_A}.rig1`]: 3, [`${WALLET_B}.rig2`]: 1 };
    if (window)
        // in small shares: more of them than are read at a time
        await redis.rPush(
            `${COIN}:shares:pplnsRound100`,
            Object.entries(round).flatMap(([worker, diff]) =>
                Array(1024 * diff).fill(`${worker}:${1 / 1024}`)
            )
        );
    else await redis.hSet(`${COIN}:shares:round100`, round);
}

async function ledger() {
    const balances = await redis.hGetAll(`${COIN}:balances`);
    return {
        a: Number(balances[`${WALLET_A}.rig1`] || 0),
        b: Number(balances[`${WALLET_B}.rig2`] || 0),
        pending: [
            await redis.sCard(`${COIN}:blocksPending`),
            await redis.hLen(`${COIN}:blocksPendingConfirms`)
        ].join(),
        confirmed: await redis.sCard(`${COIN}:blocksConfirmed`),
        kicked: await redis.sCard(`${COIN}:blocksKicked`),
        rounds: await redis.exists([
            `${COIN}:shares:round100`,
            `${COIN}:shares:pplnsRound100`,
            `${COIN}:shares:roundCurrent`
        ])
    };
}

for (const paymentMode of ['prop', 'pplns'])
    for (const nonces of [
        [NONCE, UNCLE_NONCE],
        [UNCLE_NONCE, NONCE]
    ])
        test(`${paymentMode}: a block and an uncle of one height are both split by their round (${nonces[0] === NONCE ? 'block' : 'uncle'} first)`, async (t) => {
            if (!available) return t.skip('no redis');
            const processor = await makeProcessor(blockAndUncle(), {
                paymentMode,
                minimumPayment: 1000
            });
            await seedOneHeight(nonces, paymentMode === 'pplns');

            await processor.runOnce();

            // 2 coins and 7/8 of 2, 3 to 1: none of it is left to nobody
            assert.deepEqual(await ledger(), {
                a: 2.8125,
                b: 0.9375,
                pending: '0,0',
                confirmed: 2,
                kicked: 0,
                rounds: 0
            });
        });

for (const nonces of [
    [NONCE, ORPHAN_NONCE],
    [ORPHAN_NONCE, NONCE],
    [NONCE, NONCE]
])
    test(`a round goes to the block that earned it, not back for its orphan (${nonces.map((nonce) => (nonce === NONCE ? 'block' : 'orphan')).join(', ')})`, async (t) => {
        if (!available) return t.skip('no redis');
        const processor = await makeProcessor(blockAndUncle(), {
            minimumPayment: 1000
        });
        await seedOneHeight(nonces);

        await processor.runOnce();

        // the same for a block that is on record twice: it is paid once
        assert.deepEqual(await ledger(), {
            a: 1.5,
            b: 0.5,
            pending: '0,0',
            confirmed: 1,
            kicked: 1,
            rounds: 0
        });
    });

for (const [part, key, what] of [
    ['receipts', '0xt1', 'busy'],
    ['blocks', '100', 'missing'],
    ['blocks', '101', 'busy'],
    ['blocks', '101', 'missing'],
    ['uncles', '101:0', 'busy'],
    ['uncles', '101:0', 'missing']
] as const)
    test(`a height is settled as a whole: all of its blocks wait while the node cannot answer for one (${part} ${key} ${what})`, async (t) => {
        if (!available) return t.skip('no redis');
        const state = blockAndUncle();
        const answers: Record<string, any> = state[part];
        const answer = answers[key];
        answers[key] = what;
        const processor = await makeProcessor(state, { minimumPayment: 1000 });
        await seedOneHeight([UNCLE_NONCE, NONCE]);

        await processor.runOnce();
        assert.deepEqual(await ledger(), {
            a: 0,
            b: 0,
            pending: '2,2',
            confirmed: 0,
            kicked: 0,
            rounds: 1
        });

        answers[key] = answer;
        await processor.runOnce();
        const { a, b, pending, rounds } = await ledger();
        assert.deepEqual([a, b, pending, rounds], [2.8125, 0.9375, '0,0', 0]);
    });

test("a block without shares on record is its finder's, and the log says so", async (t) => {
    if (!available) return t.skip('no redis');
    const warnings: string[] = [];
    const processor = await makeProcessor(
        blockAndUncle(),
        { minimumPayment: 1000 },
        { [POOL_ADDRESS]: 1 },
        {
            logger: {
                ...silentLogger,
                warning: (...args: any[]) => warnings.push(args.join(' '))
            }
        }
    );
    await seedOneHeight([NONCE]);
    await redis.del(`${COIN}:shares:round100`);

    await processor.runOnce();

    const { a, b, confirmed } = await ledger();
    assert.deepEqual([a, b, confirmed], [0, 1.98, 1]);
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, POOL_ADDRESS)),
        0.02
    );
    assert.ok(
        warnings.some((line) => line.includes('Block 100 has no shares')),
        warnings.join('\n')
    );
});

test('a credit that Redis refuses is in the log, and the rest is written', async (t) => {
    if (!available) return t.skip('no redis');
    const errors: string[] = [];
    const processor = await makeProcessor(
        blockAndUncle(),
        { minimumPayment: 1000 },
        undefined,
        {
            logger: {
                ...silentLogger,
                error: (...args: any[]) => errors.push(args.join(' '))
            }
        }
    );
    await seedOneHeight([NONCE]);
    await redis.hSet(`${COIN}:balances`, `${WALLET_A}.rig1`, 'x');

    await processor.runOnce();

    const { b, pending, confirmed, rounds } = await ledger();
    assert.deepEqual([b, pending, confirmed, rounds], [0.5, '0,0', 1, 0]);
    assert.ok(
        errors.some((line) => line.includes(`${WALLET_A}.rig1 1.5: `)),
        errors.join('\n')
    );
});

for (const written of [false, true])
    test(`a block is credited once when Redis breaks off ${written ? 'after' : 'before'} it is settled`, async (t) => {
        if (!available) return t.skip('no redis');
        const way = await aBrokenWay('EXEC', written);
        const processor = await makeProcessor(
            blockAndUncle(),
            { minimumPayment: 1000 },
            undefined,
            { redisPort: way.port }
        );
        await seedOneHeight([NONCE, UNCLE_NONCE]);

        await assert.rejects(processor.runOnce());
        assert.equal(way.broke(), true);
        assert.equal((await ledger()).pending, written ? '0,0' : '2,2');

        await processor.runOnce();
        const { a, b, pending, confirmed } = await ledger();
        assert.deepEqual(
            [a, b, pending, confirmed],
            [2.8125, 0.9375, '0,0', 2]
        );
    });

test('payouts aggregate rigs per wallet and zero the paid balances', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {},
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state, {
        accountPassword: 'hunter2'
    });
    // Two rigs of wallet A clear the 0.5 threshold together; B stays below it.
    await redis.hSet(`${COIN}:balances`, `${WALLET_A}.rig1`, '0.4');
    await redis.hSet(`${COIN}:balances`, `${WALLET_A}.rig2`, '0.3');
    await redis.hSet(`${COIN}:balances`, `${WALLET_B}.rig1`, '0.2');

    await processor.runOnce();

    assert.equal(state.sent.length, 1, 'one transaction for wallet A only');
    assert.equal(state.sent[0].from, POOL_ADDRESS);
    assert.equal(state.sent[0].to, WALLET_A);
    assert.equal(BigInt(state.sent[0].value), 7n * 10n ** 17n);
    assert.deepEqual(state.unlockCalls[0], [POOL_ADDRESS, 'hunter2', 60]);

    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        0
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig2`)),
        0
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_B}.rig1`)),
        0.2,
        'below-threshold balances are untouched'
    );

    // What the UI reads: lifetime paid per worker and the pool total.
    assert.equal(
        Number(await redis.hGet(`${COIN}:payouts`, `${WALLET_A}.rig1`)),
        0.4
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:payouts`, `${WALLET_A}.rig2`)),
        0.3
    );
    assert.equal(Number(await redis.hGet(`${COIN}:stats`, 'totalPaid')), 0.7);

    const payments = await redis.zRange(`${COIN}:payments`, 0, -1);
    assert.equal(payments.length, 1);
    const record = JSON.parse(payments[0]);
    assert.equal(record.address, WALLET_A);
    assert.equal(record.paid, 0.7);
    assert.match(record.txid, /^0xdd/);
});

test('a payout that was booked by hand is a debt: the wallet is paid what it earns beyond it', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {},
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state);
    await redis.hSet(`${COIN}:balances`, `${WALLET_A}.rig1`, '0.9');
    // as in docs/guide.md, and for A as an explorer may spell it
    const spelled = '0x' + 'BB'.repeat(20);
    for (const wallet of [spelled, WALLET_B])
        await redis
            .multi()
            .hIncrByFloat(`${COIN}:balances`, wallet, -0.6)
            .hIncrByFloat(`${COIN}:payouts`, wallet, 0.6)
            .hIncrByFloat(`${COIN}:stats`, 'totalPaid', 0.6)
            .exec();

    await processor.runOnce();
    assert.equal(state.sent.length, 0, '0.3 is below the minimum of 0.5');

    await redis.hIncrByFloat(`${COIN}:balances`, `${WALLET_A}.rig1`, 0.4);
    await processor.runOnce();
    assert.equal(state.sent.length, 1);
    assert.equal(state.sent[0].to, WALLET_A);
    assert.equal(BigInt(state.sent[0].value), 7n * 10n ** 17n);
    assert.deepEqual(
        { ...(await redis.hGetAll(`${COIN}:balances`)) },
        { [spelled]: '0', [`${WALLET_A}.rig1`]: '0', [WALLET_B]: '-0.6' }
    );
    assert.deepEqual(
        { ...(await redis.hGetAll(`${COIN}:payouts`)) },
        { [spelled]: '0', [`${WALLET_A}.rig1`]: '1.3', [WALLET_B]: '0.6' }
    );
    assert.equal(Number(await redis.hGet(`${COIN}:stats`, 'totalPaid')), 1.9);
    const [record] = await redis.zRange(`${COIN}:payments`, 0, -1);
    assert.equal(JSON.parse(record).paid, 0.7);
});

test('a failed unlock keeps every balance and sends nothing', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {},
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: false
    };
    const processor = await makeProcessor(state, {
        accountPassword: 'wrong'
    });
    await redis.hSet(`${COIN}:balances`, `${WALLET_A}.rig1`, '1');

    await processor.runOnce();

    assert.equal(
        state.sent.length,
        0,
        'no transaction without an unlocked account'
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        1
    );
    assert.equal(
        await redis.exists(`${COIN}:payouts`),
        0,
        'nothing recorded as paid'
    );
});

const RIG_A = `${WALLET_A}.rig1`;
const RIG_B = `${WALLET_B}.rig1`;
const quietChain = (): ChainState => ({
    height: 200,
    blocks: {},
    uncles: {},
    receipts: {},
    sent: [],
    unlockCalls: [],
    unlockAccepts: true
});

async function payoutBooks() {
    return {
        balances: { ...(await redis.hGetAll(`${COIN}:balances`)) },
        payouts: { ...(await redis.hGetAll(`${COIN}:payouts`)) },
        total: await redis.hGet(`${COIN}:stats`, 'totalPaid'),
        payments: (await redis.zRange(`${COIN}:payments`, 0, -1)).map(
            (record: string) => JSON.parse(record).txid
        ),
        onItsWay: await redis.exists(`${COIN}:paymentSending`)
    };
}

/** Payouts of 1 to A and 2 to B; what the node makes of the first run. */
async function twoPayouts(
    payout: ChainState['payout'],
    more: Partial<ChainState> = {}
) {
    const state: ChainState = { ...quietChain(), payout, ...more };
    const logs: string[] = [];
    const log = (...args: any[]) => logs.push(args.join(' '));
    const logger = { debug() {}, warning: log, error: log, special: log };
    const start = () => makeProcessor(state, {}, undefined, { logger });
    const processor = await start();
    await redis.hSet(`${COIN}:balances`, RIG_A, '1');
    await redis.hSet(`${COIN}:balances`, RIG_B, '2');
    await processor.runOnce();
    const { balances, payments } = await payoutBooks();
    assert.deepEqual(balances, { [RIG_A]: '1', [RIG_B]: '2' });
    assert.deepEqual(payments, []);
    state.payout = undefined; // the node is well again
    state.down = false;
    return { state, processor, start, logs };
}
/** Each was sent once, and is in the books once. */
async function bothPaid(state: ChainState) {
    assert.deepEqual(
        state.sent.map(({ to, value }) => [to, BigInt(value)]),
        [
            [WALLET_A, 10n ** 18n],
            [WALLET_B, 2n * 10n ** 18n]
        ]
    );
    assert.deepEqual(await payoutBooks(), {
        balances: { [RIG_A]: '0', [RIG_B]: '0' },
        payouts: { [RIG_A]: '1', [RIG_B]: '2' },
        total: '3',
        payments: state.sent.map(({ hash }) => hash),
        onItsWay: 0
    });
}

test('a payout that the node refuses holds up no other one, and is tried again', async (t) => {
    if (!available) return t.skip('no redis');
    const { state, processor } = await twoPayouts('refused');
    assert.equal(state.asked!.length, 2);
    await processor.runOnce();
    await bothPaid(state);
    assert.deepEqual(
        state.sent.map(({ nonce }) => nonce),
        [0, 1]
    );
});

for (const payout of ['broken off', 'not JSON', 'already known'] as const)
    for (const forgets of payout === 'already known' ? [false] : [false, true])
        for (const next of ['the next run', 'a new process'])
            test(`a payout whose answer is ${payout}, and that the node has ${forgets ? 'not ' : ''}got: ${next} goes on with it`, async (t) => {
                if (!available) return t.skip('no redis');
                const { state, processor, start } = await twoPayouts(payout, {
                    forgets,
                    stops: true
                });
                assert.equal(state.asked!.length, 1, 'the others wait');
                assert.equal((await payoutBooks()).onItsWay, 1);
                await (
                    next === 'a new process' ? await start() : processor
                ).runOnce();
                await bothPaid(state);
                // and it was the same transaction
                const [first, again] = state.asked!;
                assert.equal(first === again, forgets);
            });

for (const payout of ['already known', 'broken off'] as const)
    test(`a payout whose answer is ${payout}, and that the node then has: it is in the books at once`, async (t) => {
        if (!available) return t.skip('no redis');
        const state: ChainState = { ...quietChain(), payout };
        const processor = await makeProcessor(state);
        await redis.hSet(`${COIN}:balances`, RIG_A, '1');
        await redis.hSet(`${COIN}:balances`, RIG_B, '2');
        for (let i = 0; i < 2; i++) {
            await processor.runOnce();
            await bothPaid(state);
        }
    });

test('a payout whose nonce another transaction took is made again, but not before that is 100 blocks deep', async (t) => {
    if (!available) return t.skip('no redis');
    const { state, processor, logs } = await twoPayouts('broken off', {
        forgets: true
    });
    state.used = { nonce: 1, height: 201 };
    for (const height of [201, 300]) {
        state.height = height;
        await processor.runOnce();
        assert.deepEqual(
            [state.sent.length, (await payoutBooks()).onItsWay],
            [0, 1]
        );
    }
    // deep enough, but the node has started again, and not that state any more
    state.height = 301;
    state.fails = ['eth_getTransactionCount'];
    await processor.runOnce();
    assert.equal((await payoutBooks()).onItsWay, 1);
    const waits = logs.filter((line) => line.includes('yet (nonce too low'));
    assert.equal(waits.length, 3);
    assert.match(waits[2], /the node is busy/);

    state.fails = [];
    await processor.runOnce();
    await bothPaid(state);
    assert.deepEqual(
        state.sent.map(({ nonce }) => nonce),
        [1, 2]
    );
});

test('a payout that is in the chain for long is not made again because the node fails when it is asked for it', async (t) => {
    if (!available) return t.skip('no redis');
    const { state, processor } = await twoPayouts('broken off', {
        stops: true
    });
    state.height = 1000;
    state.used = { nonce: 1, height: 201 };
    for (const method of [
        'eth_getTransactionByHash',
        'eth_blockNumber',
        'eth_getTransactionCount'
    ]) {
        state.fails = [method];
        await processor.runOnce().catch(() => {});
        assert.equal(state.sent.length, 1, method);
    }
    state.fails = [];
    await processor.runOnce();
    await bothPaid(state);
});

test('a nonce that another transaction takes during the run stops only that payout', async (t) => {
    if (!available) return t.skip('no redis');
    const state = quietChain();
    const processor = await makeProcessor(state);
    await redis.hSet(`${COIN}:balances`, RIG_A, '1');
    await redis.hSet(`${COIN}:balances`, RIG_B, '2');
    state.meanwhile = async (method) => {
        if (method === 'eth_signTransaction')
            state.used ??= { nonce: 1, height: 200 };
    };
    await processor.runOnce();
    assert.deepEqual(
        state.sent.map(({ to, nonce }) => [to, nonce]),
        [[WALLET_B, 1]]
    );
    const { balances, onItsWay } = await payoutBooks();
    assert.deepEqual(balances, { [RIG_A]: '1', [RIG_B]: '0' });
    assert.equal(onItsWay, 0);
});

for (const its of ['is on its way', 'is in the books already'])
    test(`nothing is sent when the payout of another process for this coin ${its}`, async (t) => {
        if (!available) return t.skip('no redis');
        const state = quietChain();
        const key = `${COIN}:paymentSending`;
        const value = '{"txid":"its payout"}';
        const processor = await makeProcessor(state);
        state.meanwhile = async (method) => {
            // this run has read the balances by now
            if (method !== 'eth_signTransaction') return;
            if (its === 'is on its way') await redis.set(key, value);
            else await redis.zAdd(`${COIN}:payments`, { score: 1, value });
        };
        await redis.hSet(`${COIN}:balances`, RIG_A, '1');
        await assert.rejects(processor.runOnce(), /another process pays/);
        assert.equal(state.asked, undefined);
        assert.equal(
            await redis.get(key),
            its === 'is on its way' ? value : null
        );
    });

test('the payout of another process stays when the node refuses ours', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = { ...quietChain(), payout: 'refused' };
    const key = `${COIN}:paymentSending`;
    const processor = await makeProcessor(state);
    state.meanwhile = async (method) => {
        // it has settled ours, and goes on
        if (method === 'eth_sendRawTransaction')
            await redis.set(key, 'its payout');
    };
    await redis.hSet(`${COIN}:balances`, RIG_A, '1');
    await processor.runOnce();
    assert.equal(state.asked!.length, 1);
    assert.equal(await redis.get(key), 'its payout');
});

for (const written of [false, true])
    test(`Redis breaks off ${written ? 'after' : 'before'} the books of a payout are written: they are written once`, async (t) => {
        if (!available) return t.skip('no redis');
        const way = await aBrokenWay('ZADD', written);
        const state = quietChain();
        const processor = await makeProcessor(state, {}, undefined, {
            redisPort: way.port
        });
        await redis.hSet(`${COIN}:balances`, RIG_A, '1');
        await redis.hSet(`${COIN}:balances`, RIG_B, '2');
        for (let i = 0; i < 2; i++) {
            await processor.runOnce();
            await bothPaid(state);
        }
        assert.equal(way.broke(), true);
    });

test('the reward schedule steps down by height, per the chain consensus', () => {
    // VirBiCoin's calcBlockReward: 8 VBC, minus 1 every 2,100,000 blocks from
    // 4,200,000, floor 1. The entry with the highest height <= block applies.
    const schedule = [
        { height: 0, reward: 8 },
        { height: 4200000, reward: 7 },
        { height: 6300000, reward: 6 },
        { height: 16800000, reward: 1 }
    ];
    const R = (h: number) => rewardWeiForHeight(h, schedule, 99);
    assert.equal(R(0), 8n * 10n ** 18n);
    assert.equal(R(4199999), 8n * 10n ** 18n);
    assert.equal(R(4200000), 7n * 10n ** 18n);
    assert.equal(R(6299999), 7n * 10n ** 18n);
    assert.equal(R(6300000), 6n * 10n ** 18n);
    assert.equal(R(99999999), 1n * 10n ** 18n);
    // Order in the file must not matter.
    assert.equal(
        rewardWeiForHeight(4200001, [schedule[1], schedule[0]], 99),
        7n * 10n ** 18n
    );
    // No schedule: the numeric fallback applies.
    assert.equal(rewardWeiForHeight(123, undefined, 2), 2n * 10n ** 18n);
});

test('solo mode credits the whole reward to the block finder', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: NONCE,
                difficulty: '0x3e8',
                uncles: [],
                transactions: []
            }
        },
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state, {
        paymentMode: 'solo',
        minimumPayment: 1000
    });
    // Two workers shared the round, but the FINDER in the pending entry is
    // WALLET_A.rig1 — solo pays only them.
    await seedPendingBlock(100, {
        [`${WALLET_A}.rig1`]: 1,
        [`${WALLET_B}.rig2`]: 9
    });

    await processor.runOnce();

    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        2,
        'the finder takes the full reward'
    );
    assert.equal(
        await redis.hGet(`${COIN}:balances`, `${WALLET_B}.rig2`),
        null,
        'non-finders get nothing in solo'
    );
});

test('pplns mode pays the snapshotted window, newest first with clipping', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: NONCE,
                difficulty: '0x64',
                uncles: [],
                transactions: []
            }
        },
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state, {
        paymentMode: 'pplns',
        pplns: { n: 2 },
        minimumPayment: 1000
    });
    await seedPendingBlock(100, { [`${WALLET_A}.rig1`]: 999 });
    // Window snapshot as shareProcessor writes it (worker:diff, newest first).
    // Block difficulty 0x64 = 100, n = 2 -> windowDiff 200: A(150) fills 150,
    // B(150) clips to 50 -> 75% / 25%.
    await redis.rPush(`${COIN}:shares:pplnsRound100`, [
        `${WALLET_A}.rig1:150`,
        `${WALLET_B}.rig2:150`
    ]);

    await processor.runOnce();

    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        1.5,
        'A gets 75% of 2 coins'
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_B}.rig2`)),
        0.5,
        'B gets the clipped 25%'
    );
    assert.equal(
        await redis.exists(`${COIN}:shares:pplnsRound100`),
        0,
        'the window snapshot is consumed'
    );
});

test('a pre-1.1.0 wei balance is refused, not paid out, and so is one that is no number', async (t) => {
    if (!available) return t.skip('no redis');
    const state: ChainState = {
        height: 200,
        blocks: {},
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(state);
    // What the old code wrote: 242 VBC expressed in wei. Read as coins it
    // would try to send 2.42e20 VBC on every cycle.
    await redis.hSet(
        `${COIN}:balances`,
        `${WALLET_A}.rig1`,
        '242000000000000000000'
    );
    for (const [i, balance] of [
        '1x',
        ' 1',
        '0b1',
        '-Infinity',
        '1e400'
    ].entries())
        await redis.hSet(
            `${COIN}:balances`,
            '0x' + String(i).repeat(40),
            balance
        );
    await redis.hSet(`${COIN}:balances`, WALLET_B, '7e-1');

    await processor.runOnce();

    assert.deepEqual(
        state.sent.map(({ to, value }) => [to, BigInt(value)]),
        [[WALLET_B, 7n * 10n ** 17n]],
        'only the good balance is paid'
    );
    assert.equal(
        await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`),
        '242000000000000000000',
        'the balance is left untouched for the operator to convert'
    );
    // whoever watches the payments hears of it, until all of them are right
    const done = () => redis.hGet(`${COIN}:stats`, 'lastPaymentRun');
    assert.equal(await done(), null);
    await redis.del(`${COIN}:balances`);
    await processor.runOnce();
    assert.ok(Number(await done()) > 0);
});

test('the pool fee is taken off the block before miners are paid', async (t) => {
    if (!available) return t.skip('no redis');
    const FEE_ADDRESS = '0x' + 'dd'.repeat(20);
    const state: ChainState = {
        height: 200,
        blocks: {
            100: {
                number: '0x64',
                nonce: NONCE,
                difficulty: '0x3e8',
                uncles: [],
                transactions: []
            }
        },
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true
    };
    const processor = await makeProcessor(
        state,
        { minimumPayment: 1000 },
        {
            [FEE_ADDRESS]: 1.0,
            // The shipped config carries a _comment here; it must not be
            // treated as a recipient address.
            _comment: 'Pool fee percentages by address'
        }
    );
    await seedPendingBlock(100, { [`${WALLET_A}.rig1`]: 1 });

    await processor.runOnce();

    // 2 VBC block: 1% to the pool, the rest to the round.
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, FEE_ADDRESS)),
        0.02,
        'the fee recipient is credited'
    );
    assert.equal(
        Number(await redis.hGet(`${COIN}:balances`, `${WALLET_A}.rig1`)),
        1.98,
        'the miner gets the block minus the fee'
    );
    assert.equal(
        await redis.hGet(`${COIN}:balances`, '_comment'),
        null,
        'a non-address key is never credited'
    );
});
