import daemonModule, { mayBeDone } from './daemon.ts';
import {
    createRedisClient,
    DECIMAL,
    execCommands,
    recentConfirmedCommands
} from './redisUtil.ts';
import {
    bookSending,
    dropSending,
    readSending,
    startSending,
    type Sending
} from './paymentSending.ts';
import { pplnsPercents, readPplnsWindow } from './pplnsLogic.ts';
import type { Logger } from './logUtil.ts';

/*
 * Ethash payment processor: the open-ethereum-pool model on NAMP's Redis
 * layout.
 *
 * An Ethash block pays its reward to the sealing node's etherbase, so unlike
 * the Bitcoin flow there is no wallet transaction to watch. Instead the
 * processor resolves each pending candidate against the chain itself:
 *
 *   pending entry (headerHash:nonce:height:worker:time)
 *     -> wait minConf confirmations
 *     -> the block at that height carries our nonce   -> CANONICAL
 *        reward = blockReward + tx fees + uncle inclusion bonus
 *     -> an uncle within 7 blocks carries our nonce   -> UNCLE
 *        reward = blockReward * (8 - depth) / 8
 *     -> neither                                      -> ORPHAN
 *        shares return to the current round
 *
 * Credits are split over the round's shares in wei (BigInt; a float cannot
 * hold wei) and kept in coins, with 8 decimals, in <coin>:balances. The node
 * signs the payouts (eth_signTransaction) from the pool address — it must hold
 * that key — optionally unlocking it first with personal_unlockAccount.
 */

const UNCLE_DEPTH = 7;

/**
 * No real pool balance reaches a trillion coins; anything above this is a
 * pre-v1.1.0 wei value sitting in a field that now holds coins.
 */
const LEGACY_WEI_THRESHOLD = 1e12;

/**
 * Reward for a block at a given height, in wei.
 *
 * Chains step their subsidy down over time (VirBiCoin: 8 VBC, minus 1 every
 * 2,100,000 blocks from block 4,200,000, floor 1 — see go-virbicoin
 * consensus.go), so the coin definition may carry a schedule:
 *
 *   "blockRewardSchedule": [
 *       { "height": 0, "reward": 8 },
 *       { "height": 4200000, "reward": 7 },
 *       ...
 *   ]
 *
 * The entry with the highest height not above the block applies. A plain
 * numeric blockReward stays supported as a single-entry schedule.
 */
export function rewardWeiForHeight(
    height: number,
    schedule: Array<{ height: number; reward: number }> | undefined,
    fallbackCoins: number
): bigint {
    if (Array.isArray(schedule) && schedule.length) {
        const sorted = [...schedule].sort((a, b) => a.height - b.height);
        let chosen = sorted[0];
        for (const entry of sorted) {
            if (entry.height <= height) chosen = entry;
            else break;
        }
        return coinsToWei(chosen.reward);
    }
    return coinsToWei(fallbackCoins);
}

/** Coins (float, as configs express amounts) to wei without float drift. */
export function coinsToWei(coins: number): bigint {
    return BigInt(Math.round(coins * 1e6)) * 10n ** 12n;
}

/**
 * Wei to coins at 8 decimals — the unit every other part of the portal reads
 * from <coin>:balances, :payouts and :immature. The arithmetic stays in wei
 * (BigInt); only what is persisted for the UI is converted, exactly like the
 * Bitcoin flow converts satoshis.
 */
export function weiToCoins(wei: bigint): number {
    return Number(wei / 10n ** 10n) / 1e8;
}

/**
 * Pool fee recipients and the total percentage they take, from the pool's
 * rewardRecipients map. Keys that are not addresses (the shipped `_comment`,
 * for one) are ignored rather than credited to nothing.
 */
export function parseRewardRecipients(
    rewardRecipients: Record<string, unknown> | undefined
): { recipients: Array<{ address: string; percent: number }>; total: number } {
    const recipients: Array<{ address: string; percent: number }> = [];
    let total = 0;
    for (const address of Object.keys(rewardRecipients || {})) {
        if (!/^0x[0-9a-fA-F]{40}$/.test(address)) continue;
        const percent = parseFloat(String((rewardRecipients as any)[address]));
        if (!(percent > 0)) continue;
        recipients.push({ address, percent });
        total += percent;
    }
    return { recipients, total };
}

/** A percentage of a wei amount, without leaving BigInt. */
export function percentOfWei(wei: bigint, percent: number): bigint {
    const SCALE = 1000000n;
    return (wei * BigInt(Math.round(percent * Number(SCALE)))) / (100n * SCALE);
}

/** Split a reward over shares; the remainder stays with the pool address. */
export function splitReward(
    rewardWei: bigint,
    shares: Record<string, string | number>
): Record<string, bigint> {
    const SCALE = 1_000_000_000n;
    let total = 0n;
    const scaled: Record<string, bigint> = {};
    for (const worker of Object.keys(shares)) {
        const value = BigInt(Math.round(Number(shares[worker]) * 1e9));
        if (value <= 0n) continue;
        scaled[worker] = value;
        total += value;
    }
    const out: Record<string, bigint> = {};
    if (total <= 0n) return out;
    for (const worker of Object.keys(scaled)) {
        out[worker] = (rewardWei * ((scaled[worker] * SCALE) / total)) / SCALE;
    }
    return out;
}

function SetupForPool(
    logger: Logger,
    poolOptions: any,
    setupFinished: (ok: boolean) => void
) {
    const coin = poolOptions.coin.name;
    const processingConfig = poolOptions.paymentProcessing;
    const logSystem = 'Payments';
    const logComponent = coin;

    const minConf = Math.max(processingConfig.minConf || 120, 10);
    const intervalSecs = Math.max(processingConfig.paymentInterval || 120, 30);
    /*
     * Maturity and payouts are different jobs on different clocks. Resolving
     * a matured block credits balances and moves it out of the pending list;
     * sending money waits for a payout interval and a minimum. Tying both to
     * paymentInterval meant a long payout cadence left matured blocks sitting
     * as "pending" in the UI for hours. This loop is the fast one.
     */
    const blockCheckSecs = Math.max(
        processingConfig.blockCheckInterval || Math.min(intervalSecs, 60),
        15
    );
    // prop: the block's round shares. solo: the finder takes it all.
    // pplns: the last-N-shares window snapshotted by shareProcessor at find
    // time (worker:diff entries, newest first; window = n x block difficulty,
    // multiplier 1 — ethash share difficulty already counts hashes).
    const paymentMode = (processingConfig.paymentMode || 'prop').toLowerCase();
    const pplnsN =
        parseFloat(
            (processingConfig.pplns && processingConfig.pplns.n) as any
        ) || 2;
    // The pool's cut, taken off every block before miners are paid — the same
    // contract as the Bitcoin flow's rewardRecipients.
    const { recipients: feeRecipients, total: feePercent } =
        parseRewardRecipients(poolOptions.rewardRecipients);
    const rewardSchedule = poolOptions.coin.blockRewardSchedule;
    const fallbackReward = processingConfig.blockReward || 2;
    const rewardWeiAt = (height: number) =>
        rewardWeiForHeight(height, rewardSchedule, fallbackReward);
    const minPaymentWei = coinsToWei(processingConfig.minimumPayment || 0.1);
    const poolAddress = poolOptions.address;
    const accountPassword = processingConfig.accountPassword;

    const daemon = new (daemonModule as any).interface(
        [processingConfig.daemon || poolOptions.daemons[0]],
        function (severity: string, message: string) {
            (logger as any)[severity](logSystem, logComponent, message);
        }
    );
    const redisClient = createRedisClient(poolOptions.redis);
    redisClient.on('error', (err: any) =>
        logger.error(logSystem, logComponent, `Redis error: ${err}`)
    );

    function rpc(method: string, params: any[]): Promise<any> {
        return new Promise((resolve, reject) => {
            daemon.cmd(
                method,
                params,
                (result: any) => {
                    if (result.error) reject(result.error);
                    else resolve(result.response);
                },
                true
            );
        });
    }

    const hex = (n: number | bigint) => '0x' + n.toString(16);
    const sameNonce = (a: any, b: any) =>
        String(a || '').toLowerCase() === String(b || '').toLowerCase();

    /** Fees actually paid inside a block: sum of gasUsed * gasPrice. */
    async function blockFeesWei(block: any): Promise<bigint> {
        let fees = 0n;
        const transactions = (block.transactions || []).slice(0, 200);
        for (const tx of transactions) {
            const receipt = await rpc('eth_getTransactionReceipt', [tx.hash]);
            if (!receipt) continue;
            const gasUsed = BigInt(receipt.gasUsed || 0);
            const gasPrice = BigInt(
                receipt.effectiveGasPrice || tx.gasPrice || 0
            );
            fees += gasUsed * gasPrice;
        }
        return fees;
    }

    interface Resolution {
        kind: 'confirmed' | 'kicked';
        rewardWei: bigint;
        /** Difficulty of the block that earned the reward (window sizing). */
        blockDifficulty?: number;
    }

    /** A block deep in the chain. A node without it cannot decide anything. */
    async function chainBlock(height: number, full: boolean) {
        const block = await rpc('eth_getBlockByNumber', [hex(height), full]);
        if (!block) throw new Error(`the node has no block ${height}`);
        return block;
    }

    /** Decide what a matured candidate became on chain. */
    async function resolveCandidate(
        height: number,
        nonce: string
    ): Promise<Resolution> {
        const block = await chainBlock(height, true);
        if (sameNonce(block.nonce, nonce)) {
            const reward = rewardWeiAt(height);
            const fees = await blockFeesWei(block);
            const uncleBonus =
                BigInt((block.uncles || []).length) * (reward / 32n);
            return {
                kind: 'confirmed',
                rewardWei: reward + fees + uncleBonus,
                blockDifficulty: parseInt(block.difficulty, 16) || 0
            };
        }
        for (let depth = 1; depth <= UNCLE_DEPTH; depth++) {
            const host = await chainBlock(height + depth, false);
            for (let i = 0; i < (host.uncles || []).length; i++) {
                const uncle = await rpc('eth_getUncleByBlockNumberAndIndex', [
                    hex(height + depth),
                    hex(i)
                ]);
                if (!uncle)
                    throw new Error(
                        `the node has no uncle ${i} of block ${height + depth}`
                    );
                if (
                    sameNonce(uncle.nonce, nonce) &&
                    parseInt(uncle.number, 16) === height
                ) {
                    // The consensus formula scales by the reward of the block
                    // that INCLUDED the uncle: (uncleHeight + 8 - hostHeight)
                    // x R(host) / 8, which is (8 - depth) x R / 8 here.
                    const hostReward = rewardWeiAt(height + depth);
                    return {
                        kind: 'confirmed',
                        rewardWei: (hostReward * BigInt(8 - depth)) / 8n,
                        blockDifficulty: parseInt(host.difficulty, 16) || 0
                    };
                }
            }
        }
        return { kind: 'kicked', rewardWei: 0n };
    }

    /** Per-worker weights for a block, per the configured payment mode. */
    async function weightsForBlock(
        height: number,
        finderWorker: string,
        blockDifficulty: number
    ): Promise<Record<string, number | string>> {
        if (paymentMode === 'solo') {
            return finderWorker ? { [finderWorker]: 1 } : {};
        }
        if (paymentMode === 'pplns') {
            const key = `${coin}:shares:pplnsRound${height}`;
            const windowDiff = pplnsN * blockDifficulty;
            const percents = pplnsPercents(
                await readPplnsWindow(
                    (start, stop) => redisClient.lRange(key, start, stop),
                    windowDiff
                ),
                windowDiff
            );
            if (Object.keys(percents).length) return percents;
            // An empty window (fresh pool, missing snapshot) must not burn
            // the block: fall back to the round shares.
        }
        return await redisClient.hGetAll(`${coin}:shares:round${height}`);
    }

    /** The commands that credit a block's reward, per the payment mode. */
    async function creditCommands(
        height: number,
        rewardWei: bigint,
        finderWorker: string,
        blockDifficulty: number
    ) {
        let shares = await weightsForBlock(
            height,
            finderWorker,
            blockDifficulty
        );
        if (!Object.keys(shares).length) {
            logger.warning(
                logSystem,
                logComponent,
                `Block ${height} has no shares on record: its reward goes to its finder, ${finderWorker}`
            );
            shares = finderWorker ? { [finderWorker]: 1 } : {};
        }
        const commands: Array<Array<string | number>> = [];
        const credit = (worker: string, wei: bigint) => {
            const amount = weiToCoins(wei);
            if (amount > 0)
                commands.push([
                    'HINCRBYFLOAT',
                    `${coin}:balances`,
                    worker,
                    amount
                ]);
        };
        // Fee first, miners split what is left.
        let minersWei = rewardWei;
        for (const recipient of feeRecipients) {
            const feeWei = percentOfWei(rewardWei, recipient.percent);
            if (feeWei <= 0n) continue;
            minersWei -= feeWei;
            credit(recipient.address, feeWei);
        }
        const split = splitReward(minersWei, shares);
        for (const worker of Object.keys(split)) credit(worker, split[worker]);
        return commands;
    }

    /**
     * What each worker stands to earn from blocks that have not matured yet.
     * Recomputed from scratch every cycle (blocks move out of pending, and an
     * orphan must not leave a phantom credit behind), so the key is replaced
     * rather than incremented.
     */
    async function refreshImmature(pending: string[], currentHeight: number) {
        const immature: Record<string, number> = {};
        for (const entry of pending) {
            const [, , heightRaw, finder] = entry.split(':');
            const height = parseInt(heightRaw, 10);
            if (!Number.isFinite(height)) continue;
            if (currentHeight - height >= minConf) continue; // resolved below

            const block = await rpc('eth_getBlockByNumber', [
                hex(height),
                false
            ]).catch(() => null);
            const weights = await weightsForBlock(
                height,
                finder,
                block ? parseInt(block.difficulty, 16) || 0 : 0
            );
            const gross = rewardWeiAt(height);
            let net = gross;
            for (const recipient of feeRecipients) {
                net -= percentOfWei(gross, recipient.percent);
            }
            const split = splitReward(net, weights);
            for (const worker of Object.keys(split)) {
                immature[worker] =
                    (immature[worker] || 0) + weiToCoins(split[worker]);
            }
        }
        await redisClient.del(`${coin}:immature`);
        for (const worker of Object.keys(immature)) {
            if (immature[worker] > 0) {
                await redisClient.hSet(
                    `${coin}:immature`,
                    worker,
                    immature[worker].toString()
                );
            }
        }
    }

    /**
     * Settle all of the pool's blocks at one height together, in one MULTI. A
     * block and the uncles of its height share one round: each of them is split
     * by those shares, and only then the round goes (or back into the live one,
     * when all of them are orphans). Settled one by one, the second one found
     * the shares gone, and its reward was credited to nobody.
     */
    async function settleHeight(height: number, entries: string[]) {
        const blocks: Array<{
            entry: string;
            nonce: string;
            finder: string;
            resolution: Resolution;
        }> = [];
        for (const entry of entries) {
            const [, nonce, , finder] = entry.split(':');
            // one block, however often it is on record, is paid once
            const twice = blocks.some((other) => sameNonce(other.nonce, nonce));
            try {
                blocks.push({
                    entry,
                    nonce,
                    finder,
                    resolution: twice
                        ? { kind: 'kicked', rewardWei: 0n }
                        : await resolveCandidate(height, nonce)
                });
            } catch (e: any) {
                // Chain data is temporarily unanswerable; never decide on
                // uncertainty — the height stays pending for next cycle.
                logger.warning(
                    logSystem,
                    logComponent,
                    `Could not resolve block ${height} yet: ${e?.message || e}`
                );
                return;
            }
        }

        const good = blocks.filter((b) => b.resolution.kind === 'confirmed');
        const roundKey = `${coin}:shares:round${height}`;
        const commands: Array<Array<string | number>> = [];
        for (const { finder, resolution } of good)
            commands.push(
                ...(await creditCommands(
                    height,
                    resolution.rewardWei,
                    finder,
                    resolution.blockDifficulty || 0
                ))
            );
        if (!good.length) {
            const shares = await redisClient.hGetAll(roundKey);
            for (const worker of Object.keys(shares))
                commands.push([
                    'HINCRBYFLOAT',
                    `${coin}:shares:roundCurrent`,
                    worker,
                    shares[worker]
                ]);
        }
        commands.push(
            ['DEL', roundKey, `${coin}:shares:pplnsRound${height}`],
            ...recentConfirmedCommands(
                coin,
                good.map((b) => b.entry)
            )
        );
        for (const { entry, resolution } of blocks)
            commands.push(
                ['SREM', `${coin}:blocksPending`, entry],
                [
                    'SADD',
                    `${coin}:blocks${resolution.kind === 'confirmed' ? 'Confirmed' : 'Kicked'}`,
                    entry
                ],
                ['HDEL', `${coin}:blocksPendingConfirms`, entry.split(':')[0]]
            );
        try {
            await execCommands(redisClient, commands);
        } catch (e: any) {
            // Redis goes on after a command that it refuses (a balance that is
            // no number): the height is settled, and the rest is for a human.
            if (!e?.errorIndexes) throw e;
            for (const i of e.errorIndexes)
                logger.error(
                    logSystem,
                    logComponent,
                    `Block ${height} is settled, but Redis refused ${commands[i].join(' ')}: ${e.replies[i]?.message}`
                );
        }

        for (const { resolution } of blocks) {
            if (resolution.kind === 'confirmed') {
                cycle.matured++;
                logger.special(
                    logSystem,
                    logComponent,
                    `Block ${height} matured: ${weiToCoins(resolution.rewardWei)} ${
                        poolOptions.coin.symbol
                    } credited over its round`
                );
            } else {
                cycle.orphaned++;
                logger.warning(
                    logSystem,
                    logComponent,
                    `Block ${height} was orphaned${good.length ? '' : '; its shares return to the current round'}`
                );
            }
        }
    }

    async function processPendingBlocks(currentHeight: number) {
        const pending = await redisClient.sMembers(`${coin}:blocksPending`);
        cycle.pending = pending.length;
        await refreshImmature(pending, currentHeight);
        const matured = new Map<number, string[]>();
        for (const entry of pending) {
            const [blockHash, , heightRaw] = entry.split(':');
            const height = parseInt(heightRaw, 10);
            if (!Number.isFinite(height)) continue;

            const confirmations = currentHeight - height;
            if (confirmations < minConf) {
                cycle.immature++;
                await redisClient.hSet(
                    `${coin}:blocksPendingConfirms`,
                    blockHash,
                    confirmations
                );
                continue;
            }
            matured.set(height, [...(matured.get(height) || []), entry]);
        }
        for (const [height, entries] of matured)
            await settleHeight(height, entries);
    }

    /** Counters for the per-cycle summary. */
    let cycle = {
        pending: 0,
        immature: 0,
        matured: 0,
        orphaned: 0,
        walletsBelowMinimum: 0,
        paid: 0,
        payoutErrors: 0
    };

    async function book(sending: Sending) {
        await bookSending(redisClient, coin, sending, (message) =>
            logger.error(logSystem, logComponent, message)
        );
        const { paid, address, txid } = sending.payment;
        cycle.paid++;
        logger.special(
            logSystem,
            logComponent,
            `Paid ${paid} ${poolOptions.coin.symbol} to ${address} (${txid})`
        );
    }

    /**
     * Gives it to the node, unless that has it already. Returns the node's error
     * when it refuses it and does not have it: then it was not sent. Fails when
     * nobody knows.
     */
    async function send({ raw, payment }: Sending): Promise<any> {
        const known = () => rpc('eth_getTransactionByHash', [payment.txid]);
        if (await known()) return null;
        try {
            await rpc('eth_sendRawTransaction', [raw]);
        } catch (e: any) {
            if (!(await known())) {
                if (mayBeDone(e)) throw e;
                return e;
            }
        }
        return null;
    }

    /**
     * The last payout, when the books do not have it yet: an answer was lost, or
     * the process ended in the middle. It is signed, so it can be sent again:
     * the chain takes it once. True when that is settled, and payouts can go on.
     */
    async function settleLastPayout() {
        const sending = await readSending(redisClient, coin);
        if (!sending) return true;
        const { paid, address, txid } = sending.payment;
        const it = `The payout of ${paid} ${poolOptions.coin.symbol} to ${address} (${txid})`;
        const refusal = await send(sending);
        if (refusal) {
            // It can never get in once another transaction has its nonce. That
            // is final 100 blocks later (a node has the state of 128 blocks).
            // After it has started again, it has only the new ones for a while.
            const height = parseInt(await rpc('eth_blockNumber', []), 16);
            const why = [refusal.message];
            const used = await rpc('eth_getTransactionCount', [
                sending.from,
                hex(Math.max(height - 100, 0))
            ]).catch((e: any) => {
                why.push(`its nonces 100 blocks ago: ${e?.message || e}`);
                return '0x0';
            });
            if (!(parseInt(used, 16) > sending.nonce)) {
                cycle.payoutErrors++;
                logger.warning(
                    logSystem,
                    logComponent,
                    `${it} cannot be sent yet (${why.join('; ')}), and the others wait for it`
                );
                return false;
            }
            await dropSending(redisClient, coin, sending);
            logger.warning(
                logSystem,
                logComponent,
                `${it} was not made: another transaction has its nonce ${sending.nonce}. It is made again`
            );
            return true;
        }
        await book(sending);
        return true;
    }

    async function processPayouts() {
        if (!(await settleLastPayout())) {
            paidAll = false;
            return;
        }
        const read: any = await redisClient
            .multi()
            .hGetAll(`${coin}:balances`)
            .zCard(`${coin}:payments`)
            .exec();
        const balances: Record<string, string> = read[0];
        let payments: number = read[1];
        // Rigs share one wallet: aggregate "0xwallet.rig" entries per wallet.
        // Balances are stored in coins (the portal-wide unit); the transfer
        // amount is computed back in wei so nothing is lost in the send.
        // An entry below 0 is a debt: a payout that was booked by hand
        // (docs/guide.md, "When the answer to a payment is lost"). It counts against
        // the other entries of the wallet, which is paid what is left.
        const byWallet: Record<
            string,
            { total: bigint; workers: Record<string, number> }
        > = {};
        for (const worker of Object.keys(balances)) {
            // one wallet, however its rigs spell it (0xAbC… or 0xabc…)
            const wallet = worker.split('.')[0].toLowerCase();
            if (!/^0x[0-9a-f]{40}$/.test(wallet)) continue;
            const coins = DECIMAL.test(balances[worker])
                ? Number(balances[worker])
                : NaN;
            if (coins === 0) continue;
            // Balances before v1.1.0 were stored in wei in this same field.
            // Paying one out as coins would try to send 1e18 times too much —
            // refuse and say so rather than hammering the daemon forever. The
            // same for one that is no number: Redis could not subtract from it.
            if (!Number.isFinite(coins) || coins > LEGACY_WEI_THRESHOLD) {
                cycle.payoutErrors++;
                paidAll = false;
                logger.error(
                    logSystem,
                    logComponent,
                    `Balance for ${worker} is ${balances[worker]}, which is not a ` +
                        'plausible coin amount — it looks like a wei-format balance ' +
                        'written before v1.1.0. Divide it by 1e18 (see ' +
                        'docs/ethash.md, "Upgrading from a pre-1.1.0 ledger"); ' +
                        'this worker is skipped until then.'
                );
                continue;
            }
            byWallet[wallet] = byWallet[wallet] || { total: 0n, workers: {} };
            byWallet[wallet].total += coinsToWei(coins);
            byWallet[wallet].workers[worker] = coins;
        }

        let unlocked = false;
        let nonce: number | undefined;
        for (const wallet of Object.keys(byWallet)) {
            const { total, workers } = byWallet[wallet];
            if (total < minPaymentWei) {
                cycle.walletsBelowMinimum++;
                continue;
            }

            if (accountPassword && !unlocked) {
                try {
                    await rpc('personal_unlockAccount', [
                        poolAddress,
                        accountPassword,
                        60
                    ]);
                    unlocked = true;
                } catch (e: any) {
                    cycle.payoutErrors++;
                    paidAll = false;
                    logger.error(
                        logSystem,
                        logComponent,
                        `Could not unlock ${poolAddress}: ${e?.message || e}; payouts wait`
                    );
                    return;
                }
            }

            const failed = (e: any) => {
                cycle.payoutErrors++;
                paidAll = false;
                logger.error(
                    logSystem,
                    logComponent,
                    `Payout to ${wallet} failed: ${e?.message || e}; balance kept`
                );
            };

            let sending: Sending;
            try {
                nonce ??= parseInt(
                    await rpc('eth_getTransactionCount', [
                        poolAddress,
                        'pending'
                    ]),
                    16
                );
                const transfer = {
                    from: poolAddress,
                    to: wallet,
                    value: hex(total)
                };
                const { raw, tx } = await rpc('eth_signTransaction', [
                    {
                        ...transfer,
                        gas: await rpc('eth_estimateGas', [transfer]),
                        gasPrice: await rpc('eth_gasPrice', []),
                        nonce: hex(nonce)
                    }
                ]);
                const paid = weiToCoins(total);
                sending = {
                    from: poolAddress,
                    nonce,
                    raw,
                    payment: {
                        time: Date.now(),
                        txid: tx.hash,
                        paid,
                        miners: 1,
                        blocks: [],
                        amounts: { [wallet]: paid },
                        address: wallet
                    },
                    books: [
                        ...Object.keys(workers).flatMap((worker) => [
                            // Subtract what was paid rather than zeroing: a
                            // credit that landed between reading the balance
                            // and sending must survive.
                            [
                                'HINCRBYFLOAT',
                                `${coin}:balances`,
                                worker,
                                -workers[worker]
                            ],
                            // Lifetime paid per worker — what the UI's "paid"
                            // column and the worker stats page read.
                            [
                                'HINCRBYFLOAT',
                                `${coin}:payouts`,
                                worker,
                                workers[worker]
                            ]
                        ]),
                        // Pool-wide total, shown next to the found blocks.
                        ['HINCRBYFLOAT', `${coin}:stats`, 'totalPaid', paid]
                    ]
                };
            } catch (e: any) {
                failed(e);
                continue;
            }

            await startSending(redisClient, coin, sending, payments);
            let refusal;
            try {
                refusal = await send(sending);
            } catch (e: any) {
                cycle.payoutErrors++;
                paidAll = false;
                logger.error(
                    logSystem,
                    logComponent,
                    `The answer to the payout of ${sending.payment.paid} ${poolOptions.coin.symbol} ` +
                        `to ${wallet} is lost (${e?.message || JSON.stringify(e)}): ` +
                        'the next payout run goes on with it'
                );
                return;
            }
            if (refusal) {
                await dropSending(redisClient, coin, sending);
                failed(refusal);
                nonce = undefined; // another transaction may have it
                continue;
            }
            nonce++;
            await book(sending);
            payments++;
        }
    }

    let stopped = false;
    let timer: any = null;
    let blockTimer: any = null;

    /** One line an operator can read to see what the cycle did, and why. */
    function summarize() {
        const parts = [
            `${cycle.pending} pending (${cycle.immature} awaiting ${minConf} confirmations)`,
            `${cycle.matured} matured`,
            ...(cycle.orphaned ? [`${cycle.orphaned} orphaned`] : []),
            cycle.paid ? `${cycle.paid} payout(s) sent` : 'no payouts sent',
            ...(cycle.walletsBelowMinimum
                ? [
                      `${cycle.walletsBelowMinimum} wallet(s) below the ${
                          processingConfig.minimumPayment || 0.1
                      } ${poolOptions.coin.symbol} minimum`
                  ]
                : []),
            ...(cycle.payoutErrors ? [`${cycle.payoutErrors} error(s)`] : [])
        ];
        logger.debug(logSystem, logComponent, `Cycle: ${parts.join(', ')}`);
    }

    const resetCycle = () => {
        cycle = {
            pending: 0,
            immature: 0,
            matured: 0,
            orphaned: 0,
            walletsBelowMinimum: 0,
            paid: 0,
            payoutErrors: 0
        };
    };

    // A slow chain query must not let two runs of the same loop overlap and
    // credit a block twice.
    let resolving = false;
    let paying = false;
    // whether the payout run has paid everyone it was to pay
    let paidAll = true;

    async function resolveCycle() {
        if (!resolving) {
            resolving = true;
            resetCycle();
            try {
                const currentHeight = parseInt(
                    await rpc('eth_blockNumber', []),
                    16
                );
                await processPendingBlocks(currentHeight);
                summarize();
            } catch (e: any) {
                logger.error(
                    logSystem,
                    logComponent,
                    `Block maturity check failed: ${e?.message || e}`
                );
            } finally {
                resolving = false;
            }
        }
        if (!stopped) {
            blockTimer = setTimeout(resolveCycle, blockCheckSecs * 1000);
        }
    }

    async function payoutRun() {
        paidAll = true;
        await processPayouts();
        // when a run last came to its end with nothing wrong, for whoever
        // watches the payments (/api/health)
        if (paidAll)
            await redisClient.hSet(
                `${coin}:stats`,
                'lastPaymentRun',
                Date.now()
            );
    }

    async function payoutCycle() {
        if (!paying) {
            paying = true;
            try {
                await payoutRun();
                if (cycle.paid || cycle.payoutErrors) summarize();
            } catch (e: any) {
                logger.error(
                    logSystem,
                    logComponent,
                    `Payout cycle failed: ${e?.message || e}`
                );
            } finally {
                paying = false;
            }
            logger.debug(logSystem, logComponent, 'Finished interval');
        }
        if (!stopped) {
            timer = setTimeout(payoutCycle, intervalSecs * 1000);
        }
    }

    const processor = {
        // Exposed for tests and shutdown; production runs on the timer.
        runOnce: async () => {
            resetCycle();
            const currentHeight = parseInt(
                await rpc('eth_blockNumber', []),
                16
            );
            await processPendingBlocks(currentHeight);
            await payoutRun();
        },
        stop: async () => {
            stopped = true;
            if (timer) clearTimeout(timer);
            if (blockTimer) clearTimeout(blockTimer);
            await redisClient.close().catch(() => {});
        }
    };

    /*
     * Payouts sign from poolOptions.address, which must be an account the
     * node holds a key for. A mismatch only surfaces at the first payout —
     * hours later, once blocks mature — as "no key for given address", so
     * check it at startup while the operator is still watching.
     */
    (async function checkPayoutAccount() {
        const accounts: string[] =
            (await rpc('eth_accounts', []).catch(() => null)) || [];
        const held = accounts.map((a) => a.toLowerCase());
        if (!held.length) {
            logger.warning(
                logSystem,
                logComponent,
                'The daemon holds no accounts, so payouts cannot be signed. ' +
                    'Import the pool address key into its keystore ' +
                    '(gvbc account import) — see docs/ethash.md.'
            );
            return;
        }
        if (!held.includes(String(poolAddress).toLowerCase())) {
            logger.error(
                logSystem,
                logComponent,
                `Payouts are configured to send from ${poolAddress}, but the ` +
                    `daemon only holds ${held.join(', ')}. Every payout will ` +
                    'fail with "no key for given address" until the pool ' +
                    'address matches an account in the keystore, or that key ' +
                    'is imported.'
            );
        }
    })();

    // createRedisClient() already connects (failures surface on 'error'),
    // and node-redis queues commands until the socket is ready.
    logger.debug(
        logSystem,
        logComponent,
        `Ethash payment processing: payouts every ${intervalSecs}s, block ` +
            `maturity checked every ${blockCheckSecs}s, mode ${paymentMode}, minConf ${minConf}, ` +
            `blockReward ${
                Array.isArray(rewardSchedule) && rewardSchedule.length
                    ? 'schedule(' + rewardSchedule.length + ' steps)'
                    : fallbackReward
            } ${poolOptions.coin.symbol}, ` +
            `minimumPayment ${processingConfig.minimumPayment || 0.1}, ` +
            `pool fee ${feePercent}%`
    );
    blockTimer = setTimeout(resolveCycle, blockCheckSecs * 1000);
    timer = setTimeout(payoutCycle, intervalSecs * 1000);
    setupFinished(true);

    return processor;
}

export default SetupForPool;
