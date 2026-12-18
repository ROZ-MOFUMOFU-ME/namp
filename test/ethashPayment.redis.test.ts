import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createClient } from 'redis';

import setupEthashPayments, {
    coinsToWei,
    weiToCoins,
    splitReward,
    rewardWeiForHeight,
    parseRewardRecipients,
    percentOfWei
} from '../src/ethashPaymentProcessor.ts';

/*
 * Ethash payment processing: the open-ethereum-pool model — resolve each
 * pending candidate against the chain (canonical / uncle / orphan), credit
 * balances in wei, pay out with eth_sendTransaction.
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
    sent: any[];
    unlockCalls: any[];
    unlockAccepts: boolean;
    /** What becomes of the answer to eth_sendTransaction. */
    payout?: 'refused' | 'broken off' | 'not JSON';
}

function startMockGeth(state: ChainState): Promise<http.Server> {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            const call = JSON.parse(body);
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
                case 'eth_sendTransaction':
                    state.sent.push(call.params[0]);
                    if (state.payout === 'not JSON')
                        return void res.writeHead(503).end('<html>');
                    if (state.payout === 'broken off') {
                        res.writeHead(200, { 'Content-Length': 999 }).write(
                            '{'
                        );
                        return void setTimeout(() => req.socket.destroy(), 5);
                    }
                    if (state.payout)
                        error = { code: -32000, message: 'insufficient funds' };
                    else result = '0x' + 'dd'.repeat(32);
                    break;
                default:
                    error = { code: -32601, message: 'Method not found' };
            }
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

/**
 * A way to Redis that breaks off once: at the first EXEC, or at the answer to
 * it, the first array (or error) that comes after it.
 */
async function brokenWay(written: boolean) {
    let breaks = true;
    const sockets: net.Socket[] = [];
    const way = net.createServer((near) => {
        const far = net.connect(PORT, HOST);
        const end = () => [near, far].forEach((one) => one.destroy());
        let asked = '';
        let kept: string | undefined;
        sockets.push(near, far);
        for (const one of [near, far]) one.on('error', end).on('close', end);
        near.on('data', (data) => {
            asked += data;
            if (breaks && asked.includes('EXEC')) {
                breaks = false;
                if (!written) return end();
                kept = '';
            }
            far.write(data);
        });
        far.on('data', (data) => {
            if (kept === undefined) return near.write(data);
            kept += data;
            if (/(^|\n)[*-]/.test(kept)) end();
        });
    });
    await new Promise<void>((resolve) => way.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => {
        sockets.forEach((socket) => socket.destroy());
        way.close();
    });
    return {
        port: (way.address() as net.AddressInfo).port,
        broke: () => !breaks
    };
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
    redis = createClient({ socket: { host: HOST, port: PORT } });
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
        await redis.rPush(
            `${COIN}:shares:pplnsRound100`,
            Object.entries(round).map(([worker, diff]) => `${worker}:${diff}`)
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
        const way = await brokenWay(written);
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

async function twoPayouts(payout: ChainState['payout']) {
    const state: ChainState = {
        height: 200,
        blocks: {},
        uncles: {},
        receipts: {},
        sent: [],
        unlockCalls: [],
        unlockAccepts: true,
        payout
    };
    const processor = await makeProcessor(state);
    await redis.hSet(`${COIN}:balances`, `${WALLET_A}.rig1`, '1');
    await redis.hSet(`${COIN}:balances`, `${WALLET_B}.rig1`, '2');
    await processor.runOnce();
    assert.deepEqual(
        { ...(await redis.hGetAll(`${COIN}:balances`)) },
        { [`${WALLET_A}.rig1`]: '1', [`${WALLET_B}.rig1`]: '2' }
    );
    assert.equal(await redis.exists(`${COIN}:payouts`), 0);
    state.payout = undefined; // the node is well again
    await processor.runOnce();
    return state.sent;
}

test('a payout that the node refuses holds up no other one, and is tried again', async (t) => {
    if (!available) return t.skip('no redis');
    const sent = await twoPayouts('refused');
    assert.equal(sent.length, 4);
    assert.equal(await redis.zCard(`${COIN}:payments`), 2);
});
for (const payout of ['broken off', 'not JSON'] as const) {
    test(`a payout whose answer is ${payout} may have been sent: no more payouts`, async (t) => {
        if (!available) return t.skip('no redis');
        const sent = await twoPayouts(payout);
        assert.equal(sent.length, 1);
        assert.equal(await redis.zCard(`${COIN}:payments`), 0);
    });
}

for (const written of [false, true])
    test(`a payout is not made again when Redis breaks off ${written ? 'after' : 'before'} its books are written`, async (t) => {
        if (!available) return t.skip('no redis');
        const way = await brokenWay(written);
        const state: ChainState = {
            height: 200,
            blocks: {},
            uncles: {},
            receipts: {},
            sent: [],
            unlockCalls: [],
            unlockAccepts: true
        };
        const errors: string[] = [];
        const processor = await makeProcessor(state, {}, undefined, {
            redisPort: way.port,
            logger: {
                ...silentLogger,
                error: (...args: any[]) => errors.push(args.join(' '))
            }
        });
        const rigs = [`${WALLET_A}.rig1`, `${WALLET_A}.rig2`];
        for (const rig of rigs) await redis.hSet(`${COIN}:balances`, rig, '1');

        await processor.runOnce();
        assert.equal(way.broke(), true);
        await redis.hIncrByFloat(`${COIN}:balances`, rigs[0], 1);
        await processor.runOnce();
        assert.equal(state.sent.length, 1);
        assert.ok(
            errors.some(
                (line) =>
                    line.includes('0xdddd') && line.includes('No more payouts')
            ),
            errors.join('\n')
        );
        // all of the books or nothing
        assert.deepEqual(
            {
                balances: { ...(await redis.hGetAll(`${COIN}:balances`)) },
                payouts: { ...(await redis.hGetAll(`${COIN}:payouts`)) },
                total: await redis.hGet(`${COIN}:stats`, 'totalPaid'),
                payments: await redis.zCard(`${COIN}:payments`)
            },
            written
                ? {
                      balances: { [rigs[0]]: '1', [rigs[1]]: '0' },
                      payouts: { [rigs[0]]: '1', [rigs[1]]: '1' },
                      total: '2',
                      payments: 1
                  }
                : {
                      balances: { [rigs[0]]: '2', [rigs[1]]: '1' },
                      payouts: {},
                      total: null,
                      payments: 0
                  }
        );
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
