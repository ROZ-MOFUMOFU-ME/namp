import {
    createRedisClient,
    DECIMAL,
    describeRedis,
    execCommands,
    recentConfirmedCommands,
    sendRawCommand
} from './redisUtil.ts';
import {
    bookSending,
    dropSending,
    readSending,
    startSending,
    type Sending
} from './paymentSending.ts';
import {
    dppsRateScalar,
    emaNext,
    realizedLuck,
    basePPS as basePPSOf
} from './ppsLogic.ts';
import {
    pplnsShareTotals,
    pplnsWindowDiff,
    readPplnsWindow
} from './pplnsLogic.ts';
import {
    avgFeePerBlock,
    fppsEffectiveReward,
    ppsPlusFeePart
} from './feeRewardLogic.ts';
import { esmppsAllocate, smppsAllocate, parseDebtEntry } from './smppsLogic.ts';
import setupEthashPayments from './ethashPaymentProcessor.ts';
import { isEthashAlgorithm } from './algoProperties.ts';
import { createCoinAmounts, roundTo } from './statsUtil.ts';
import async from 'async';
import daemonModule, { mayBeDone } from './daemon.ts';
import * as StratumUtil from './util.ts';
import algos from './algoProperties.ts';
import type { Logger } from './logUtil.ts';

export default function (logger: Logger) {
    const poolConfigs: any = JSON.parse(process.env.pools as string);

    const enabledPools: any = [];

    Object.keys(poolConfigs).forEach(function (coin) {
        const poolOptions = poolConfigs[coin];
        if (
            poolOptions.paymentProcessing &&
            poolOptions.paymentProcessing.enabled
        )
            enabledPools.push(coin);
    });

    enabledPools.forEach(function (coin: any) {
        const poolOptions = poolConfigs[coin];
        // Ethash chains pay the etherbase directly, so their maturity and
        // payout model is chain-side; route them to the ethash processor.
        const setup = isEthashAlgorithm(poolOptions.coin.algorithm)
            ? setupEthashPayments
            : SetupForPool;
        setup(logger, poolOptions, function () {
            // Ethash pools may omit the dedicated payment daemon and
            // fall back to the pool's own; announce whichever is in use.
            const paymentDaemon =
                poolOptions.paymentProcessing.daemon ||
                (poolOptions.daemons && poolOptions.daemons[0]) ||
                {};
            logger.debug(
                'Payments',
                coin,
                'Payment processing setup with daemon (' +
                    (paymentDaemon.user || '') +
                    '@' +
                    paymentDaemon.host +
                    ':' +
                    paymentDaemon.port +
                    ') and redis (' +
                    describeRedis(poolOptions.redis) +
                    ')'
            );
        });
    });
}

function SetupForPool(logger: Logger, poolOptions: any, setupFinished: any) {
    const coin = poolOptions.coin.name;
    const processingConfig = poolOptions.paymentProcessing;

    const logSystem = 'Payments';
    const logComponent = coin;

    // default tx fee
    const txFee = 1000;

    let opidCount = 0;
    let opids: any = [];

    // zcash team recommends 10 confirmations for safety from orphaned blocks
    const minConfShield = Math.max(processingConfig.minConf || 10, 1); // Don't allow 0 conf transactions.
    const minConfPayout = Math.max(processingConfig.minConf || 10, 1);
    if (minConfPayout < 3) {
        logger.warning(
            logSystem,
            logComponent,
            logComponent + ' minConf of 3 is recommended.'
        );
    }

    // minimum paymentInterval of 60 seconds
    const paymentIntervalSecs = Math.max(
        processingConfig.paymentInterval || 120,
        30
    );
    if (parseInt(processingConfig.paymentInterval) < 120) {
        logger.warning(
            logSystem,
            logComponent,
            ' minimum paymentInterval of 120 seconds recommended.'
        );
    }

    const maxBlocksPerPayment = Math.max(
        processingConfig.maxBlocksPerPayment || 3,
        1
    );

    // Payment mode: prop (default, proportional), pplnt (time-weighted), solo
    // (whole block reward to the finder), pps (fixed pay-per-share, share-based),
    // or dpps (dynamic PPS — PPS whose per-share rate auto-throttles on the pool's
    // realized luck, floored at rateMin; see docs/payment-schemes.md §5).
    const paymentMode = processingConfig.paymentMode || 'prop';
    if (
        [
            'prop',
            'pplnt',
            'pplns',
            'solo',
            'pps',
            'dpps',
            'fpps',
            'ppsplus',
            'smpps',
            'esmpps'
        ].indexOf(paymentMode) === -1
    ) {
        logger.warning(
            logSystem,
            logComponent,
            'paymentMode "' +
                paymentMode +
                '" is not implemented; falling back to proportional (prop)'
        );
    }
    // pplnt - pay per last N time shares
    const pplntEnabled = paymentMode === 'pplnt';
    const pplntTimeQualify = processingConfig.pplnt || 0.51; // 51%
    // pplns - pay per last N shares. BLOCK-BASED (no float / liability, like
    // prop/pplnt/solo): each matured block is shared among the contributors to
    // the last N shares before it, where the window N is a multiple of the
    // network difficulty (windowDiff = pplnsN * networkDiff). The window slides
    // across round boundaries, so it is fed from a rolling share log
    // (coin:shares:pplnsWindow) snapshotted per block into
    // coin:shares:pplnsRound<height> at find time, rather than the per-round
    // coin:shares:round<height> hash. See docs/payment-schemes.md and
    // src/pplnsLogic.ts.
    const pplnsEnabled = paymentMode === 'pplns';
    const pplnsConfig = (pplnsEnabled && processingConfig.pplns) || {};
    const pplnsN = parseFloat(pplnsConfig.n) || 2; // window = N x networkDiff
    // solo - the block finder (round.minedby) takes the whole block reward
    const soloEnabled = paymentMode === 'solo';
    // pps - pay-per-share. SHARE-BASED: the pool fronts variance from a float so
    // this carries real financial liability (see docs/payment-schemes.md).
    // Miners accrue `(blockReward / networkDiff) * shareDiff` continuously into
    // coin:balances (accruePPS, below); matured block rewards are routed to the
    // pool float instead of miners. HIGH RISK — keep behind float monitoring
    // (/api/metrics) and the minFloat kill-switch.
    const ppsEnabled = paymentMode === 'pps';
    const ppsConfig = (ppsEnabled && processingConfig.pps) || {};
    const ppsBlockReward = parseFloat(ppsConfig.blockReward) || 0;
    const ppsFeePercent = parseFloat(ppsConfig.feePercent) || 0;
    const ppsMinFloat = parseFloat(ppsConfig.minFloat) || 0;
    // Accrual cannot run without a positive per-block reward basis; if pps is
    // selected but misconfigured we log and behave as prop (block-based, safe).
    const ppsActive = ppsEnabled && ppsBlockReward > 0;
    if (ppsEnabled && !ppsActive) {
        logger.error(
            logSystem,
            logComponent,
            'paymentMode "pps" requires pps.blockReward > 0 — PPS accrual is DISABLED (behaving as prop) until configured'
        );
    }
    if (ppsActive && !(ppsMinFloat > 0)) {
        logger.warning(
            logSystem,
            logComponent,
            'pps.minFloat is 0 — the float kill-switch is effectively off; set a safety floor to bound pool liability'
        );
    }
    // dpps - DYNAMIC pay-per-share. PPS plus a feedback controller: the per-share
    // rate is scaled by the pool's realized luck (smoothed actualReward /
    // expectedReward) so payouts auto-throttle when the pool runs underwater,
    // floored at rateMin and capped at full PPS. Shares the entire PPS accrual
    // path (shareBuffer drain + float kill-switch); only the per-share rate differs.
    const dppsEnabled = paymentMode === 'dpps';
    const dppsConfig = (dppsEnabled && processingConfig.dpps) || {};
    const dppsBlockReward = parseFloat(dppsConfig.blockReward) || 0;
    let dppsTargetMargin = parseFloat(dppsConfig.targetMargin);
    if (!(dppsTargetMargin >= 0 && dppsTargetMargin < 1))
        dppsTargetMargin = 0.02;
    let dppsRateMin = parseFloat(dppsConfig.rateMin);
    if (!(dppsRateMin >= 0 && dppsRateMin <= 1)) dppsRateMin = 0.5;
    const dppsSmoothingWindow = Math.max(
        parseInt(dppsConfig.smoothingWindow) || 100,
        1
    );
    const dppsMinFloat = parseFloat(dppsConfig.minFloat) || 0;
    const dppsActive = dppsEnabled && dppsBlockReward > 0;
    if (dppsEnabled && !dppsActive) {
        logger.error(
            logSystem,
            logComponent,
            'paymentMode "dpps" requires dpps.blockReward > 0 — D-PPS accrual is DISABLED (behaving as prop) until configured'
        );
    }
    if (dppsActive && !(dppsMinFloat > 0)) {
        logger.warning(
            logSystem,
            logComponent,
            'dpps.minFloat is 0 — the float kill-switch is effectively off; set a safety floor to bound pool liability'
        );
    }
    // fpps - FULL pay-per-share. PPS whose per-share rate also pays out the
    // pool's expected transaction fees: the rate basis is
    // (blockReward + smoothed avg tx fee) instead of just the subsidy. Each
    // matured block's fee (round.reward - blockReward) is sampled into a fee EMA
    // (feePending/feeBlocksPending -> feeEma in coin:pps:stats, rolled by
    // accruePPS); like PPS the whole matured reward goes to the float. SHARE-
    // BASED — same float / kill-switch risk as pps. See docs/payment-schemes.md.
    const fppsEnabled = paymentMode === 'fpps';
    const fppsConfig = (fppsEnabled && processingConfig.fpps) || {};
    const fppsBlockReward = parseFloat(fppsConfig.blockReward) || 0;
    const fppsFeePercent = parseFloat(fppsConfig.feePercent) || 0;
    const fppsMinFloat = parseFloat(fppsConfig.minFloat) || 0;
    const fppsFeeWindow = Math.max(parseInt(fppsConfig.feeWindow) || 100, 1);
    const fppsActive = fppsEnabled && fppsBlockReward > 0;
    if (fppsEnabled && !fppsActive) {
        logger.error(
            logSystem,
            logComponent,
            'paymentMode "fpps" requires fpps.blockReward > 0 — FPPS accrual is DISABLED (behaving as prop) until configured'
        );
    }
    if (fppsActive && !(fppsMinFloat > 0)) {
        logger.warning(
            logSystem,
            logComponent,
            'fpps.minFloat is 0 — the float kill-switch is effectively off; set a safety floor to bound pool liability'
        );
    }
    // ppsplus - PPS+. The block SUBSIDY is paid via PPS accrual (share-based,
    // from the float); each matured block's TX-FEE portion
    // (round.reward - blockReward) is distributed PPLNS-style to recent shares
    // (block-based) instead of being routed to the float. So it reuses both the
    // PPS accrual path (subsidy) and the PPLNS rolling-window path (fees). The
    // subsidy stays in the wallet to back the accrual. SHARE-BASED on the
    // subsidy leg — same float / kill-switch risk as pps.
    const ppsplusEnabled = paymentMode === 'ppsplus';
    const ppsplusConfig = (ppsplusEnabled && processingConfig.ppsplus) || {};
    const ppsplusBlockReward = parseFloat(ppsplusConfig.blockReward) || 0;
    const ppsplusFeePercent = parseFloat(ppsplusConfig.feePercent) || 0;
    const ppsplusMinFloat = parseFloat(ppsplusConfig.minFloat) || 0;
    const ppsplusN = parseFloat(ppsplusConfig.n) || 2; // fee window = N x networkDiff
    const ppsplusActive = ppsplusEnabled && ppsplusBlockReward > 0;
    if (ppsplusEnabled && !ppsplusActive) {
        logger.error(
            logSystem,
            logComponent,
            'paymentMode "ppsplus" requires ppsplus.blockReward > 0 — PPS+ accrual is DISABLED (behaving as prop) until configured'
        );
    }
    if (ppsplusActive && !(ppsplusMinFloat > 0)) {
        logger.warning(
            logSystem,
            logComponent,
            'ppsplus.minFloat is 0 — the float kill-switch is effectively off; set a safety floor to bound pool liability'
        );
    }
    // smpps / esmpps - SHARED MAXIMUM PPS family. Miners accrue a PPS-style
    // amount per share into an OWED ledger, but the pool only releases
    // owed -> coin:balances up to the income it has actually earned (matured
    // block rewards, tracked as coin:smpps:stats.budget). Credited balances
    // therefore never exceed realized income, so the pool can carry deferred
    // *debt* but never an unbacked liability — this bounds the bankruptcy risk
    // of plain PPS. smpps pays oldest debt first (FIFO, coin:smpps:debt list);
    // esmpps equalizes (every miner the same fraction of owed, coin:smpps:owed
    // hash). See docs/payment-schemes.md and src/smppsLogic.ts.
    const smppsEnabled = paymentMode === 'smpps';
    const esmppsEnabled = paymentMode === 'esmpps';
    const smppsFamilyConfig =
        ((smppsEnabled || esmppsEnabled) &&
            (processingConfig.smpps || processingConfig.esmpps)) ||
        {};
    const smppsBlockReward = parseFloat(smppsFamilyConfig.blockReward) || 0;
    const smppsFeePercent = parseFloat(smppsFamilyConfig.feePercent) || 0;
    const smppsMinFloat = parseFloat(smppsFamilyConfig.minFloat) || 0;
    const smppsActive = smppsEnabled && smppsBlockReward > 0;
    const esmppsActive = esmppsEnabled && smppsBlockReward > 0;
    const smppsFamilyActive = smppsActive || esmppsActive;
    if ((smppsEnabled || esmppsEnabled) && !smppsFamilyActive) {
        logger.error(
            logSystem,
            logComponent,
            'paymentMode "' +
                paymentMode +
                '" requires ' +
                paymentMode +
                '.blockReward > 0 — SMPPS accrual is DISABLED (behaving as prop) until configured'
        );
    }
    // Unified share-based accrual parameters. pps / dpps / fpps / ppsplus share
    // the accrual timer, the shareBuffer drain and the float kill-switch; only
    // the per-share rate basis differs (fixed (1 - feePercent) for pps/fpps/
    // ppsplus, dynamic rateScalar for dpps; fpps adds the smoothed fee to the
    // reward basis; ppsplus accrues only the subsidy). smpps/esmpps accrue per
    // share too but via a separate ledger path (accrueSMPPS), not this one.
    const accrualActive =
        ppsActive || dppsActive || fppsActive || ppsplusActive;
    const shareBlockReward = ppsActive
        ? ppsBlockReward
        : dppsActive
          ? dppsBlockReward
          : fppsActive
            ? fppsBlockReward
            : ppsplusActive
              ? ppsplusBlockReward
              : 0;
    const shareMinFloat = ppsActive
        ? ppsMinFloat
        : dppsActive
          ? dppsMinFloat
          : fppsActive
            ? fppsMinFloat
            : ppsplusActive
              ? ppsplusMinFloat
              : 0;
    const shareFeePercent = ppsActive
        ? ppsFeePercent
        : fppsActive
          ? fppsFeePercent
          : ppsplusActive
            ? ppsplusFeePercent
            : 0;
    const shareAccrualConfig: any = ppsActive
        ? ppsConfig
        : dppsActive
          ? dppsConfig
          : fppsActive
            ? fppsConfig
            : ppsplusActive
              ? ppsplusConfig
              : {};
    // Whether a matured block's FULL reward is NOT credited to miners directly
    // in Step 3 (they are paid via accrual instead): true for pps/dpps/fpps
    // (reward -> float) and for smpps/esmpps (reward -> income budget ledger).
    // ppsplus distributes the fee portion to miners (only the subsidy backs the
    // float), so it is NOT in this group.
    const blockToFloat =
        ppsActive || dppsActive || fppsActive || smppsFamilyActive;
    // Whether the PPLNS rolling window is maintained / consumed: pure pplns and
    // ppsplus (the latter uses it only to split tx fees).
    const pplnsWindowActive = pplnsEnabled || ppsplusActive;
    // Fee window multiplier used by the active window consumer.
    const pplnsWindowN = ppsplusActive ? ppsplusN : pplnsN;
    // Human label for the active share-based accrual mode (logs only).
    const shareModeLabel = ppsActive
        ? 'PPS'
        : dppsActive
          ? 'D-PPS'
          : fppsActive
            ? 'FPPS'
            : ppsplusActive
              ? 'PPS+'
              : 'PPS';
    // PPS-family economics need the network difficulty on the SAME scale as
    // shareData.difficulty (the stratum/vardiff scale = raw daemon difficulty x
    // the algo multiplier). coin:stats.networkDiff caches the RAW daemon
    // difficulty (getmininginfo), so the per-share rate must multiply it by the
    // algo multiplier; otherwise basePPS over-credits by the multiplier — e.g.
    // 65536x on yespower/yescrypt, where getmininginfo difficulty 0.000061 is
    // really stratum difficulty ~4. multiplier-1 algos (sha256d, quark) are
    // unaffected. Used by accruePPS / accrueSMPPS.
    const algoMultiplier =
        (algos[poolOptions.coin.algorithm] &&
            algos[poolOptions.coin.algorithm].multiplier) ||
        1;

    const requireShielding = poolOptions.coin.requireShielding === true;
    const fee = parseFloat(poolOptions.coin.txfee) || parseFloat(0.0004 as any);
    const maxUnshieldAmount = processingConfig.maxUnshieldAmount || 100.0;
    logger.debug(
        logSystem,
        logComponent,
        'maxUnshieldAmount: ' + maxUnshieldAmount
    );

    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' requireShielding: ' + requireShielding
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' minConf: ' + minConfShield
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' payments txfee reserve: ' + fee
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' maxBlocksPerPayment: ' + maxBlocksPerPayment
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent +
            ' PPLNT: ' +
            pplntEnabled +
            ', time period: ' +
            pplntTimeQualify
    );

    const daemon = new (daemonModule as any).interface(
        [processingConfig.daemon],
        function (severity: any, message: any) {
            (logger as any)[severity](logSystem, logComponent, message);
        }
    );
    const redisClient = createRedisClient(
        poolOptions.redis,
        function (err: any) {
            logger.error(
                logSystem,
                logComponent,
                'Redis client had an error: ' + JSON.stringify(err.message)
            );
        }
    );

    let magnitude: any;
    let minPaymentSatoshis: any;
    let coinPrecision: any;

    let paymentInterval: any;
    const paymentDaemon =
        processingConfig.daemon.host + ':' + processingConfig.daemon.port;

    // Bitcoin Core 0.17+ moved the wallet fields (ismine, etc.) off
    // `validateaddress` onto the new `getaddressinfo` RPC. Rather than trust a
    // hand-set per-pool flag (the old `BTCover17`), probe the daemon once for
    // the method: it can never be misconfigured and self-heals if a coin's
    // wallet crosses the 0.17 boundary. Detection is capability-based, not
    // version-based, because these altcoin forks carry their own version
    // numbers that do not map onto Bitcoin Core's. The resolved command is
    // shared by validateAddress and validateTAddress (both need `ismine`).
    let addressInfoCmd: string | null = null;

    function resolveAddressInfoCmd(callback: any) {
        if (addressInfoCmd !== null) return callback();
        const probeAddress =
            poolOptions.address != false
                ? poolOptions.address
                : poolOptions.tAddress;
        if (!probeAddress) {
            // Nothing transparent to probe with; validateAddress short-circuits
            // when address is false, so the legacy default is harmless.
            addressInfoCmd = 'validateaddress';
            return callback();
        }
        daemon.cmd(
            'getaddressinfo',
            [probeAddress],
            function (result: any) {
                const err = result.error;
                const methodMissing =
                    !!err &&
                    (err.code === -32601 ||
                        /method not found/i.test(err.message || ''));
                // away, or still loading: asked again with the next try
                if (err && !methodMissing) return callback();
                addressInfoCmd = methodMissing
                    ? 'validateaddress'
                    : 'getaddressinfo';
                logger.debug(
                    logSystem,
                    logComponent,
                    'Daemon address-info RPC auto-detected as `' +
                        addressInfoCmd +
                        '`'
                );
                callback();
            },
            true
        );
    }

    function validateAddress(callback: any) {
        const cmd = addressInfoCmd || 'validateaddress';
        if (poolOptions.address != false) {
            daemon.cmd(
                cmd,
                [poolOptions.address],
                function (result: any) {
                    if (result.error) {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with payment processing daemon ' +
                                JSON.stringify(result.error)
                        );
                        callback(true);
                    } else if (!result.response || !result.response.ismine) {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Daemon does not own pool address - payment processing can not be done with this daemon, ' +
                                JSON.stringify(result.response)
                        );
                        callback(true);
                    } else {
                        callback();
                    }
                },
                true
            );
        } else callback();
    }
    function validateTAddress(callback: any) {
        daemon.cmd(
            addressInfoCmd || 'validateaddress',
            [poolOptions.tAddress],
            function (result: any) {
                if (result.error) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error with payment processing daemon ' +
                            JSON.stringify(result.error)
                    );
                    callback(true);
                } else if (!result.response || !result.response.ismine) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Daemon does not own pool address - payment processing can not be done with this daemon, ' +
                            JSON.stringify(result.response)
                    );
                    callback(true);
                } else {
                    callback();
                }
            },
            true
        );
    }
    function validateZAddress(callback: any) {
        daemon.cmd(
            'z_validateaddress',
            [poolOptions.zAddress],
            function (result: any) {
                if (result.error) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error with payment processing daemon ' +
                            JSON.stringify(result.error)
                    );
                    callback(true);
                } else if (!result.response || !result.response.ismine) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Daemon does not own pool address - payment processing can not be done with this daemon, ' +
                            JSON.stringify(result.response)
                    );
                    callback(true);
                } else {
                    callback();
                }
            },
            true
        );
    }
    function getBalance(callback: any) {
        daemon.cmd(
            'getbalance',
            [],
            function (result: any) {
                if (result.error) {
                    return callback(true);
                }
                try {
                    const d = result.data
                        .split('result":')[1]
                        .split(',')[0]
                        .split('.')[1];
                    magnitude = parseInt('10' + new Array(d.length).join('0'));
                    minPaymentSatoshis = parseInt(
                        (processingConfig.minimumPayment * magnitude) as any
                    );
                    coinPrecision = magnitude.toString().length - 1;
                } catch (e) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error detecting number of satoshis in a coin, cannot do payment processing. Tried parsing: ' +
                            result.data
                    );
                    return callback(true);
                }
                callback();
            },
            true,
            true
        );
    }

    function asyncComplete(err: any) {
        if (err) {
            // the daemon may be away, or still loading: again, until it is there
            setTimeout(setup, 60000);
            return;
        }
        if (paymentInterval) {
            //clearInterval(paymentInterval);
            clearTimeout(paymentInterval);
        }
        paymentInterval = setTimeout(
            processPayments,
            paymentIntervalSecs * 1000
        );
        //paymentInterval = setInterval(processPayments, paymentIntervalSecs * 1000);
        //setTimeout(processPayments, 100);
        setupFinished(true);
    }

    function setup() {
        resolveAddressInfoCmd(function () {
            if (requireShielding === true) {
                async.parallel(
                    [
                        validateAddress,
                        validateTAddress,
                        validateZAddress,
                        getBalance
                    ],
                    asyncComplete
                );
            } else {
                async.parallel([validateAddress, getBalance], asyncComplete);
            }
        });
    }
    setup();

    //get t_address coinbalance
    function listUnspent(
        addr: any,
        notAddr: any,
        minConf: any,
        displayBool: any,
        callback: any
    ) {
        let args: any[];
        if (addr !== null) {
            args = [minConf, 99999999, [addr]];
        } else {
            addr = 'Payout wallet';
            args = [minConf, 99999999];
        }
        daemon.cmd('listunspent', args, function (result: any) {
            if (!result || result.error || result[0].error) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error with RPC call listunspent ' +
                        addr +
                        ' ' +
                        JSON.stringify(result[0].error)
                );
                callback(true);
            } else {
                let tBalance = parseFloat(0 as any);
                if (
                    result[0].response != null &&
                    result[0].response.length > 0
                ) {
                    for (
                        let i = 0, len = result[0].response.length;
                        i < len;
                        i++
                    ) {
                        if (
                            result[0].response[i].address &&
                            result[0].response[i].address !== notAddr
                        ) {
                            tBalance += parseFloat(
                                result[0].response[i].amount || 0
                            );
                        }
                    }
                    tBalance = coinsRound(tBalance);
                }
                if (displayBool === true) {
                    logger.special(
                        logSystem,
                        logComponent,
                        addr + ' balance of ' + tBalance
                    );
                }
                callback(null, coinsToSatoshies(tBalance), minConf);
            }
        });
    }

    // get z_address coinbalance
    function listUnspentZ(
        addr: any,
        minConf: any,
        displayBool: any,
        callback: any
    ) {
        daemon.cmd('z_getbalance', [addr, minConf], function (result: any) {
            if (!result || result.error || result[0].error) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error with RPC call z_getbalance ' +
                        addr +
                        ' ' +
                        JSON.stringify(result[0].error)
                );
                callback(true);
            } else {
                let zBalance = parseFloat(0 as any);
                if (result[0].response != null) {
                    zBalance = coinsRound(result[0].response);
                }
                if (displayBool === true) {
                    logger.special(
                        logSystem,
                        logComponent,
                        addr.substring(0, 14) +
                            '...' +
                            addr.substring(addr.length - 14) +
                            ' balance: ' +
                            zBalance.toFixed(8)
                    );
                }
                callback(null, coinsToSatoshies(zBalance), minConf);
            }
        });
    }

    //send t_address balance to z_address
    function sendTToZ(callback: any, tBalance: any, minConf: any) {
        if (callback === true) return;
        // NB: `x === NaN` is ALWAYS false in JS, so the old guard never fired and
        // a NaN balance (e.g. the daemon answers RPC with -28 "Rescanning..." so
        // the balance never resolves to a number) flowed straight into z_sendmany
        // as amount=NaN -> daemon error -3 "Amount is not a number". Guard for any
        // non-finite balance and skip this cycle instead.
        if (typeof tBalance !== 'number' || !isFinite(tBalance)) {
            logger.error(
                logSystem,
                logComponent,
                'tBalance is not a finite number (' +
                    tBalance +
                    ') for sendTToZ - skipping (daemon warming up / rescanning?)'
            );
            return;
        }
        if (tBalance - txFee <= 0) return;

        // do not allow more than a single z_sendmany operation at a time
        if (opidCount > 0) {
            logger.warning(
                logSystem,
                logComponent,
                'sendTToZ is waiting, too many z_sendmany operations already in progress.'
            );
            return;
        }

        const amount = satoshisToCoins(tBalance - txFee);
        const params = [
            poolOptions.address,
            [{ address: poolOptions.zAddress, amount: amount }],
            minConf,
            satoshisToCoins(txFee)
        ];
        daemon.cmd('z_sendmany', params, function (result: any) {
            //Check if payments failed because wallet doesn't have enough coins to pay for tx fees
            if (
                !result ||
                result.error ||
                result[0].error ||
                !result[0].response
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error trying to shield balance ' +
                        amount +
                        ' ' +
                        JSON.stringify(result[0].error)
                );
                callback = function () {};
                callback(true);
            } else {
                const opid = result.response || result[0].response;
                opidCount++;
                opids.push(opid);
                logger.debug(
                    logSystem,
                    logComponent,
                    'Shield balance ' + amount + ' ' + opid
                );
                callback = function () {};
                callback(null);
            }
        });
    }

    // send z_address balance to t_address
    function sendZToT(callback: any, zBalance: any, minConf: any) {
        if (callback === true) return;
        // Same broken `=== NaN` guard as sendTToZ: it never fired, so a non-finite
        // z balance (daemon still rescanning -> RPC -28) reached z_sendmany as
        // amount=NaN. Guard properly and skip.
        if (typeof zBalance !== 'number' || !isFinite(zBalance)) {
            logger.error(
                logSystem,
                logComponent,
                'zBalance is not a finite number (' +
                    zBalance +
                    ') for sendZToT - skipping (daemon warming up / rescanning?)'
            );
            return;
        }
        if (zBalance - txFee <= 0) return;

        // do not allow more than a single z_sendmany operation at a time
        if (opidCount > 0) {
            logger.warning(
                logSystem,
                logComponent,
                'sendZToT is waiting, too many z_sendmany operations already in progress.'
            );
            return;
        }

        let amount = satoshisToCoins(zBalance - txFee);
        // unshield no more than 100 KOTO at a time
        if (amount > maxUnshieldAmount) amount = maxUnshieldAmount;

        const params = [
            poolOptions.zAddress,
            [{ address: poolOptions.tAddress, amount: amount }],
            minConf,
            satoshisToCoins(txFee)
        ];
        daemon.cmd('z_sendmany', params, function (result: any) {
            //Check if payments failed because wallet doesn't have enough coins to pay for tx fees
            if (
                !result ||
                result.error ||
                result[0].error ||
                !result[0].response
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error trying to send z_address coin balance to payout t_address.' +
                        JSON.stringify(result[0].error)
                );
                callback = function () {};
                callback(true);
            } else {
                const opid = result.response || result[0].response;
                opidCount++;
                opids.push(opid);
                logger.debug(
                    logSystem,
                    logComponent,
                    'Unshield funds for payout ' + amount + ' ' + opid
                );
                callback = function () {};
                callback(null);
            }
        });
    }

    function cacheNetworkStats() {
        const params: any = null;
        daemon.cmd('getmininginfo', params, function (result: any) {
            if (
                !result ||
                result.error ||
                result[0].error ||
                !result[0].response
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error with RPC call getmininginfo ' +
                        JSON.stringify(result[0].error)
                );
                return;
            }

            const coin = logComponent;
            const finalRedisCommands: any = [];

            if (result[0].response.blocks !== null) {
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkBlocks',
                    result[0].response.blocks
                ]);
            }
            // Raw PoW network difficulty: PoS/PoW hybrid daemons return
            // difficulty as an object {proof-of-work, proof-of-stake}; take the
            // PoW value. Pure-PoW daemons return a scalar.
            const _networkDiff =
                result[0].response.difficulty !== null
                    ? typeof result[0].response.difficulty == 'object'
                        ? result[0].response.difficulty['proof-of-work']
                        : result[0].response.difficulty
                    : null;
            if (_networkDiff !== null) {
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkDiff',
                    _networkDiff
                ]);
            }
            // networkHash source of truth. On PoS/PoW hybrid coins the daemon's
            // networkhashps folds in the (far harder) PoS difficulty and reads
            // orders of magnitude too high (e.g. VIPSTARCOIN ~568 TH/s), which
            // breaks pool Luck and the network-hashrate gauge. When the coin
            // opts in via coin.networkHashFromDiff, derive the PoW-only network
            // hashrate from the raw PoW difficulty instead:
            //   networkHash = rawPoWDiff * 2^32 / blockTime
            // (algo-multiplier independent). Pure-PoW coins are untouched.
            if (poolOptions.coin.networkHashFromDiff && _networkDiff !== null) {
                const _blockTime = poolOptions.coin.blockTime || 90;
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkHash',
                    (parseFloat(_networkDiff) * Math.pow(2, 32)) / _blockTime
                ]);
            } else if (result[0].response.networkhashps !== null) {
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkHash',
                    result[0].response.networkhashps
                ]);
            }

            daemon.cmd(
                poolOptions.coin.getInfo ? 'getinfo' : 'getnetworkinfo',
                params,
                function (result: any) {
                    if (
                        !result ||
                        result.error ||
                        result[0].error ||
                        !result[0].response
                    ) {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with RPC call getinfo or getnetworkinfo ' +
                                JSON.stringify(result[0].error)
                        );
                        return;
                    }

                    if (result[0].response.connections !== null) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkConnections',
                            result[0].response.connections
                        ]);
                    }
                    if (result[0].response.version !== null) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkVersion',
                            result[0].response.version
                        ]);
                    }
                    if (result[0].response.protocolversion !== null) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkProtocolVersion',
                            result[0].response.protocolversion
                        ]);
                    }
                    if (
                        result[0].response.subversion !== null &&
                        result[0].response.subversion !== undefined
                    ) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkSubVersion',
                            result[0].response.subversion
                        ]);
                    } else if (
                        poolOptions.coin.subVersion &&
                        result[0].response.version != null
                    ) {
                        // Old wallets (getInfo + noNetworkInfo, e.g. KumaCoin)
                        // expose no `subversion` over RPC — only a git build
                        // string in `version` (e.g. "v0.8.9.9-c60962c-dirty").
                        // Rebuild the P2P user-agent the daemon reports
                        // ("/Antenna:0.8.9.9/") from the coin's `subVersion`
                        // template, with {version} = the cleaned version.
                        const cleanVersion = String(result[0].response.version)
                            .replace(/^v/i, '')
                            .replace(/-.*$/, '');
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkSubVersion',
                            poolOptions.coin.subVersion.replace(
                                '{version}',
                                cleanVersion
                            )
                        ]);
                    }
                    if (finalRedisCommands.length <= 0) return;

                    execCommands(redisClient, finalRedisCommands).catch(
                        function (error: any) {
                            logger.error(
                                logSystem,
                                logComponent,
                                'Error with redis during call to cacheNetworkStats() ' +
                                    JSON.stringify(error.message)
                            );
                        }
                    );
                }
            );
        });
    }

    // PPS accrual (share-based "Step 0"). Runs on its own timer when pps is
    // active. Drains coin:pps:shareBuffer (written by shareProcessor) into
    // coin:balances at a fixed per-share rate, independent of block finds. The
    // pool fronts this from its float, so a minFloat kill-switch pauses accrual
    // (retaining the buffer) when the spendable wallet balance dips too low.
    // Liability is NOT tracked here — it equals the live coin:balances total
    // (payments reduce it automatically); see /api/metrics. Refs
    // docs/payment-schemes.md.
    function accruePPS() {
        // Kill-switch / float guard: never accrue liability the wallet can't
        // back. getbalance is the spendable pool balance (the float).
        daemon.cmd('getbalance', [], function (result: any) {
            if (
                !result ||
                result.error ||
                result[0].error ||
                result[0].response == null
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'PPS accrual: getbalance failed ' +
                        JSON.stringify(result && result[0] && result[0].error)
                );
                return;
            }
            const floatBalance = parseFloat(result[0].response) || 0;
            if (shareMinFloat > 0 && floatBalance < shareMinFloat) {
                logger.warning(
                    logSystem,
                    logComponent,
                    'Share-based accrual PAUSED (kill-switch): float ' +
                        floatBalance +
                        ' < minFloat ' +
                        shareMinFloat +
                        ' — buffer retained, miners not credited this cycle'
                );
                execCommands(redisClient, [
                    ['hset', coin + ':pps:stats', 'paused', '1'],
                    [
                        'hset',
                        coin + ':pps:stats',
                        'float',
                        floatBalance.toFixed(8)
                    ]
                ]).catch(function () {});
                return;
            }
            const statsKey = coin + ':pps:stats';
            Promise.all([
                redisClient.hGet(coin + ':stats', 'networkDiff'),
                // dpps needs the luck EMAs; fpps needs the fee EMA + pending fee
                // samples — both live in pps:stats.
                dppsActive || fppsActive
                    ? redisClient.hGetAll(statsKey)
                    : Promise.resolve({})
            ])
                .then(function (reads: any) {
                    const networkDiff = parseFloat(reads[0]) || 0;
                    const statsHash = reads[1] || {};
                    if (networkDiff <= 0) {
                        logger.warning(
                            logSystem,
                            logComponent,
                            'Share-based accrual: networkDiff not cached yet, skipping cycle'
                        );
                        return;
                    }
                    // FPPS: roll the per-block tx-fee EMA from this cycle's
                    // matured-block samples (feePending over feeBlocksPending,
                    // accumulated in Step 3), and add the smoothed fee to the
                    // reward basis so each share is paid its even slice of fees.
                    const feeEma = parseFloat(statsHash.feeEma) || 0;
                    const feePending = parseFloat(statsHash.feePending) || 0;
                    const feeBlocksPending =
                        parseFloat(statsHash.feeBlocksPending) || 0;
                    let newFeeEma = feeEma;
                    if (fppsActive && feeBlocksPending > 0) {
                        newFeeEma = emaNext(
                            feeEma,
                            avgFeePerBlock(feePending, feeBlocksPending),
                            fppsFeeWindow
                        );
                    }
                    const rewardBasis = fppsActive
                        ? fppsEffectiveReward(shareBlockReward, newFeeEma)
                        : shareBlockReward;
                    // basePPS: full value of one difficulty unit of work, in
                    // coins. networkDiff x algoMultiplier puts the cached raw
                    // daemon difficulty onto the same (stratum) scale as the
                    // accumulated shareDiff (see algoMultiplier note above).
                    const basePPS = basePPSOf(
                        rewardBasis,
                        networkDiff,
                        algoMultiplier
                    );
                    // Per-share rate. pps/fpps/ppsplus: fixed (1 - feePercent).
                    // dpps: dynamic rateScalar from smoothed realized luck
                    // (actualReward EMA / expectedReward EMA), floored at rateMin
                    // and capped at 1.0.
                    const expectedEma = parseFloat(statsHash.expectedEma) || 0;
                    const actualEma = parseFloat(statsHash.actualEma) || 0;
                    const actualPending =
                        parseFloat(statsHash.actualPending) || 0;
                    const rateScalar = dppsActive
                        ? dppsRateScalar(
                              realizedLuck(actualEma, expectedEma),
                              dppsTargetMargin,
                              dppsRateMin
                          )
                        : 1;
                    const effectiveRate = dppsActive
                        ? rateScalar
                        : 1 - shareFeePercent / 100;
                    // Atomically snapshot+drain: RENAME moves the live hash aside
                    // so shares arriving mid-accrual land in a fresh buffer and
                    // are never lost or double-counted.
                    redisClient
                        .rename(
                            coin + ':pps:shareBuffer',
                            coin + ':pps:draining'
                        )
                        .then(function () {
                            return redisClient.hGetAll(coin + ':pps:draining');
                        })
                        .then(function (buffer: any) {
                            const cmds: Array<Array<string | number>> = [];
                            let totalOwed = 0;
                            let totalDiff = 0;
                            for (const worker in buffer) {
                                const shareDiff =
                                    parseFloat(buffer[worker]) || 0;
                                if (shareDiff <= 0) continue;
                                const owed =
                                    basePPS * effectiveRate * shareDiff;
                                if (owed <= 0) continue;
                                cmds.push([
                                    'hincrbyfloat',
                                    coin + ':balances',
                                    worker,
                                    owed.toFixed(8)
                                ]);
                                totalOwed += owed;
                                totalDiff += shareDiff;
                            }
                            cmds.push(['del', coin + ':pps:draining']);
                            cmds.push(['hset', statsKey, 'paused', '0']);
                            cmds.push([
                                'hset',
                                statsKey,
                                'float',
                                floatBalance.toFixed(8)
                            ]);
                            cmds.push([
                                'hset',
                                statsKey,
                                'sharePPS',
                                basePPS.toFixed(12)
                            ]);
                            if (totalOwed > 0) {
                                cmds.push([
                                    'hincrbyfloat',
                                    statsKey,
                                    'accruedTotal',
                                    totalOwed.toFixed(8)
                                ]);
                            }
                            if (fppsActive) {
                                // Persist the rolled fee EMA and clear this
                                // cycle's pending samples (subtract the snapshot
                                // so a block maturing mid-cycle is not lost).
                                cmds.push(['hset', statsKey, 'mode', 'fpps']);
                                cmds.push([
                                    'hset',
                                    statsKey,
                                    'feeEma',
                                    newFeeEma.toFixed(8)
                                ]);
                                if (feePending !== 0) {
                                    cmds.push([
                                        'hincrbyfloat',
                                        statsKey,
                                        'feePending',
                                        (-feePending).toFixed(8)
                                    ]);
                                }
                                if (feeBlocksPending !== 0) {
                                    cmds.push([
                                        'hincrbyfloat',
                                        statsKey,
                                        'feeBlocksPending',
                                        String(-feeBlocksPending)
                                    ]);
                                }
                            }
                            if (dppsActive) {
                                // Roll the luck EMAs with this cycle's flows:
                                // expected = full-PPS value of the drained work,
                                // actual = block rewards received since the last
                                // cycle (actualPending, accrued in Step 3). Reset
                                // pending by subtracting the snapshot so a block
                                // maturing mid-cycle is not lost.
                                const newExpectedEma = emaNext(
                                    expectedEma,
                                    basePPS * totalDiff,
                                    dppsSmoothingWindow
                                );
                                const newActualEma = emaNext(
                                    actualEma,
                                    actualPending,
                                    dppsSmoothingWindow
                                );
                                cmds.push(['hset', statsKey, 'mode', 'dpps']);
                                cmds.push([
                                    'hset',
                                    statsKey,
                                    'expectedEma',
                                    newExpectedEma.toFixed(8)
                                ]);
                                cmds.push([
                                    'hset',
                                    statsKey,
                                    'actualEma',
                                    newActualEma.toFixed(8)
                                ]);
                                cmds.push([
                                    'hset',
                                    statsKey,
                                    'realizedLuck',
                                    realizedLuck(
                                        newActualEma,
                                        newExpectedEma
                                    ).toFixed(6)
                                ]);
                                cmds.push([
                                    'hset',
                                    statsKey,
                                    'rateScalar',
                                    rateScalar.toFixed(6)
                                ]);
                                if (actualPending !== 0) {
                                    cmds.push([
                                        'hincrbyfloat',
                                        statsKey,
                                        'actualPending',
                                        (-actualPending).toFixed(8)
                                    ]);
                                }
                            }
                            return execCommands(redisClient, cmds).then(
                                function () {
                                    if (totalOwed > 0) {
                                        logger.debug(
                                            logSystem,
                                            logComponent,
                                            shareModeLabel +
                                                ' accrued ' +
                                                totalOwed.toFixed(8) +
                                                ' over ' +
                                                totalDiff +
                                                ' share-diff (basePPS ' +
                                                basePPS.toFixed(12) +
                                                ', rate ' +
                                                effectiveRate.toFixed(6) +
                                                ', float ' +
                                                floatBalance +
                                                ')'
                                        );
                                    }
                                }
                            );
                        })
                        .catch(function (err: any) {
                            // RENAME rejects when no shares accumulated since the
                            // last cycle (key missing) — benign, nothing to do.
                            if (
                                err &&
                                /no such key/i.test(String(err.message))
                            ) {
                                return;
                            }
                            logger.error(
                                logSystem,
                                logComponent,
                                'Share-based accrual drain error: ' +
                                    JSON.stringify(err && err.message)
                            );
                        });
                })
                .catch(function (err: any) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Share-based accrual: redis error reading stats ' +
                            JSON.stringify(err && err.message)
                    );
                });
        });
    }

    // SMPPS-family accrual (smpps / esmpps). Separate from accruePPS: instead of
    // crediting coin:balances directly, each cycle drains coin:pps:shareBuffer
    // into an OWED ledger and then RELEASES owed -> coin:balances limited by the
    // pool's realized income (coin:smpps:stats.budget, fed by matured blocks in
    // Step 3). So balances never exceed income — the pool may carry deferred
    // debt but never an unbacked liability. smpps releases oldest debt first
    // (FIFO list coin:smpps:debt); esmpps equalizes (hash coin:smpps:owed).
    function accrueSMPPS() {
        daemon.cmd('getbalance', [], function (result: any) {
            if (
                !result ||
                result.error ||
                result[0].error ||
                result[0].response == null
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'SMPPS accrual: getbalance failed ' +
                        JSON.stringify(result && result[0] && result[0].error)
                );
                return;
            }
            const floatBalance = parseFloat(result[0].response) || 0;
            const statsKey = coin + ':smpps:stats';
            if (smppsMinFloat > 0 && floatBalance < smppsMinFloat) {
                logger.warning(
                    logSystem,
                    logComponent,
                    'SMPPS release PAUSED (kill-switch): float ' +
                        floatBalance +
                        ' < minFloat ' +
                        smppsMinFloat
                );
                execCommands(redisClient, [
                    ['hset', statsKey, 'paused', '1'],
                    ['hset', statsKey, 'float', floatBalance.toFixed(8)]
                ]).catch(function () {});
                return;
            }
            Promise.all([
                redisClient.hGet(coin + ':stats', 'networkDiff'),
                redisClient.hGet(statsKey, 'budget')
            ])
                .then(function (reads: any) {
                    const networkDiff = parseFloat(reads[0]) || 0;
                    const budget = parseFloat(reads[1]) || 0;
                    if (networkDiff <= 0) {
                        logger.warning(
                            logSystem,
                            logComponent,
                            'SMPPS accrual: networkDiff not cached yet, skipping cycle'
                        );
                        return;
                    }
                    // networkDiff x algoMultiplier → same scale as shareDiff
                    // (see algoMultiplier note); without it basePPS over-credits
                    // by the multiplier on yespower/yescrypt etc.
                    const basePPS = basePPSOf(
                        smppsBlockReward,
                        networkDiff,
                        algoMultiplier
                    );
                    const rate = 1 - smppsFeePercent / 100;
                    // Drain this cycle's shares (RENAME+HGETALL); "no such key"
                    // just means no new shares — we still release budget against
                    // any existing debt (backpay).
                    redisClient
                        .rename(
                            coin + ':pps:shareBuffer',
                            coin + ':smpps:draining'
                        )
                        .then(function () {
                            return redisClient.hGetAll(
                                coin + ':smpps:draining'
                            );
                        })
                        .catch(function (err: any) {
                            if (/no such key/i.test(String(err && err.message)))
                                return {};
                            throw err;
                        })
                        .then(function (buffer: any) {
                            const newOwed: Record<string, number> = {};
                            for (const w in buffer) {
                                const d = parseFloat(buffer[w]) || 0;
                                if (d <= 0) continue;
                                const owed = basePPS * rate * d;
                                if (owed > 0)
                                    newOwed[w] = (newOwed[w] || 0) + owed;
                            }
                            if (esmppsActive) {
                                return releaseEsmpps(
                                    newOwed,
                                    budget,
                                    floatBalance,
                                    statsKey
                                );
                            }
                            return releaseSmpps(
                                newOwed,
                                budget,
                                floatBalance,
                                statsKey
                            );
                        })
                        .catch(function (err: any) {
                            logger.error(
                                logSystem,
                                logComponent,
                                'SMPPS accrual error: ' +
                                    JSON.stringify(err && err.message)
                            );
                        });
                })
                .catch(function (err: any) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'SMPPS accrual: redis error reading stats ' +
                            JSON.stringify(err && err.message)
                    );
                });
        });
    }

    // ESMPPS release: merge new owed into the owed hash, then pay every miner the
    // same fraction of their outstanding owed that the income budget allows.
    function releaseEsmpps(
        newOwed: Record<string, number>,
        budget: number,
        floatBalance: number,
        statsKey: string
    ) {
        return redisClient.hGetAll(coin + ':smpps:owed').then(function (
            prev: any
        ) {
            const owedMap: Record<string, number> = {};
            for (const w in prev) {
                const v = parseFloat(prev[w]) || 0;
                if (v > 0) owedMap[w] = v;
            }
            for (const nw in newOwed)
                owedMap[nw] = (owedMap[nw] || 0) + newOwed[nw];
            const alloc = esmppsAllocate(owedMap, budget);
            const cmds: Array<Array<string | number>> = [];
            cmds.push(['del', coin + ':smpps:draining']);
            cmds.push(['del', coin + ':smpps:owed']);
            let totalPaid = 0;
            for (const w2 in owedMap) {
                const paid = alloc.paid[w2] || 0;
                if (paid > 0) {
                    cmds.push([
                        'hincrbyfloat',
                        coin + ':balances',
                        w2,
                        paid.toFixed(8)
                    ]);
                    totalPaid += paid;
                }
                const rem = owedMap[w2] - paid;
                if (rem > 1e-12)
                    cmds.push([
                        'hset',
                        coin + ':smpps:owed',
                        w2,
                        rem.toFixed(8)
                    ]);
            }
            return finishSmppsRelease(
                cmds,
                totalPaid,
                floatBalance,
                statsKey,
                'esmpps'
            );
        });
    }

    // SMPPS release: append new owed batches to the FIFO debt list, then pay it
    // down oldest-first up to the income budget; rewrite the remaining debt.
    function releaseSmpps(
        newOwed: Record<string, number>,
        budget: number,
        floatBalance: number,
        statsKey: string
    ) {
        return redisClient.lRange(coin + ':smpps:debt', 0, -1).then(function (
            entries: any
        ) {
            const queue = (entries || [])
                .map(parseDebtEntry)
                .filter(Boolean) as Array<{ worker: string; owed: number }>;
            for (const w in newOwed)
                queue.push({ worker: w, owed: newOwed[w] });
            const alloc = smppsAllocate(queue, budget);
            const cmds: Array<Array<string | number>> = [];
            cmds.push(['del', coin + ':smpps:draining']);
            let totalPaid = 0;
            for (const pw in alloc.paid) {
                const paid = alloc.paid[pw];
                if (paid > 0) {
                    cmds.push([
                        'hincrbyfloat',
                        coin + ':balances',
                        pw,
                        paid.toFixed(8)
                    ]);
                    totalPaid += paid;
                }
            }
            cmds.push(['del', coin + ':smpps:debt']);
            if (alloc.remaining.length > 0) {
                cmds.push(
                    (
                        ['rpush', coin + ':smpps:debt'] as Array<
                            string | number
                        >
                    ).concat(
                        alloc.remaining.map(function (b) {
                            return b.worker + ':' + b.owed.toFixed(8);
                        })
                    )
                );
            }
            return finishSmppsRelease(
                cmds,
                totalPaid,
                floatBalance,
                statsKey,
                'smpps'
            );
        });
    }

    // Shared tail for both SMPPS releases: decrement the budget by what was paid
    // (hincrbyfloat, not hset, so income arriving mid-cycle in Step 3 is never
    // overwritten), stamp stats, and run the MULTI.
    function finishSmppsRelease(
        cmds: Array<Array<string | number>>,
        totalPaid: number,
        floatBalance: number,
        statsKey: string,
        mode: string
    ) {
        if (totalPaid > 0) {
            cmds.push([
                'hincrbyfloat',
                statsKey,
                'budget',
                (-totalPaid).toFixed(8)
            ]);
            cmds.push([
                'hincrbyfloat',
                statsKey,
                'paidTotal',
                totalPaid.toFixed(8)
            ]);
        }
        cmds.push(['hset', statsKey, 'paused', '0']);
        cmds.push(['hset', statsKey, 'mode', mode]);
        cmds.push(['hset', statsKey, 'float', floatBalance.toFixed(8)]);
        return execCommands(redisClient, cmds).then(function () {
            if (totalPaid > 0) {
                logger.debug(
                    logSystem,
                    logComponent,
                    mode.toUpperCase() +
                        ' released ' +
                        totalPaid.toFixed(8) +
                        ' from income budget (float ' +
                        floatBalance +
                        ')'
                );
            }
        });
    }

    // run shielding process every x minutes (walletInterval). Default is a
    // moderate 10 min: z_sendmany is slow/fee-bearing, so a 1-minute cadence
    // just spams tiny shields and the code below even warns when the interval is
    // shorter than an operation's execution time. Override per coin in the
    // pool config (the koto example uses 2.5).
    let shieldIntervalState = 0; // do not send ZtoT and TtoZ and same time, this results in operation failed!
    const shielding_interval =
        Math.max(parseInt(poolOptions.walletInterval || 10), 1) * 60 * 1000; // run every x minutes
    // shielding not required for some equihash coins
    if (requireShielding === true) {
        const shieldInterval = setInterval(function () {
            shieldIntervalState++;
            switch (shieldIntervalState) {
                case 1:
                    listUnspent(
                        poolOptions.address,
                        null,
                        minConfShield,
                        false,
                        sendTToZ
                    );
                    break;
                default:
                    listUnspentZ(
                        poolOptions.zAddress,
                        minConfShield,
                        false,
                        sendZToT
                    );
                    shieldIntervalState = 0;
                    break;
            }
        }, shielding_interval);
    }

    // network stats caching every 58 seconds
    const stats_interval = 58 * 1000;
    const statsInterval = setInterval(function () {
        // update network stats using coin daemon
        cacheNetworkStats();
    }, stats_interval);

    // Share-based accrual timer — only when a share-based mode is active (mode
    // set + blockReward > 0: pps/dpps/fpps/ppsplus). Drains the per-share buffer
    // into coin:balances decoupled from block finds. Default 60s; override with
    // {pps|dpps|fpps|ppsplus}.accrualInterval (min 10s).
    if (accrualActive) {
        const ppsAccrualMs =
            Math.max(parseInt(shareAccrualConfig.accrualInterval) || 60, 10) *
            1000;
        setInterval(accruePPS, ppsAccrualMs);
        logger.debug(
            logSystem,
            logComponent,
            shareModeLabel +
                ' accrual enabled (blockReward ' +
                shareBlockReward +
                (dppsActive
                    ? ', targetMargin ' +
                      dppsTargetMargin +
                      ', rateMin ' +
                      dppsRateMin +
                      ', smoothingWindow ' +
                      dppsSmoothingWindow
                    : ', fee ' + shareFeePercent + '%') +
                (fppsActive ? ', feeWindow ' + fppsFeeWindow : '') +
                (ppsplusActive ? ', feeWindowN ' + ppsplusN : '') +
                ', minFloat ' +
                shareMinFloat +
                ', every ' +
                ppsAccrualMs / 1000 +
                's)'
        );
    }

    // SMPPS-family release timer — drains shares into the owed ledger and
    // releases owed -> balances bounded by realized income. Default 60s; override
    // with {smpps|esmpps}.accrualInterval (min 10s).
    if (smppsFamilyActive) {
        const smppsAccrualMs =
            Math.max(parseInt(smppsFamilyConfig.accrualInterval) || 60, 10) *
            1000;
        setInterval(accrueSMPPS, smppsAccrualMs);
        logger.debug(
            logSystem,
            logComponent,
            (esmppsActive ? 'ESMPPS' : 'SMPPS') +
                ' accrual enabled (blockReward ' +
                smppsBlockReward +
                ', fee ' +
                smppsFeePercent +
                '%, minFloat ' +
                smppsMinFloat +
                ', every ' +
                smppsAccrualMs / 1000 +
                's)'
        );
    }

    // check operation statuses every 57 seconds
    const opid_interval = 57 * 1000;
    // shielding not required for some equihash coins
    if (requireShielding === true) {
        let opidTimeout: any;
        const checkOpids = function () {
            clearTimeout(opidTimeout);
            const checkOpIdSuccessAndGetResult = function (ops: any) {
                const batchRPC: any = [];
                // if there are no op-ids
                if (ops.length == 0) {
                    // and we think there is
                    if (opidCount !== 0) {
                        // clear them!
                        opidCount = 0;
                        opids = [];
                        logger.warning(
                            logSystem,
                            logComponent,
                            'Clearing operation ids due to empty result set.'
                        );
                    }
                }
                // loop through op-ids checking their status
                ops.forEach(function (op: any, i: any) {
                    // check operation id status
                    if (op.status == 'success' || op.status == 'failed') {
                        // clear operation id result
                        const opid_index = opids.indexOf(op.id);
                        if (opid_index > -1) {
                            // clear operation id count
                            batchRPC.push(['z_getoperationresult', [[op.id]]]);
                            opidCount--;
                            opids.splice(opid_index, 1);
                        }
                        // log status to console
                        if (op.status == 'failed') {
                            if (op.error) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Shielding operation failed ' +
                                        op.id +
                                        ' ' +
                                        op.error.code +
                                        ', ' +
                                        op.error.message
                                );
                            } else {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Shielding operation failed ' + op.id
                                );
                            }
                        } else {
                            logger.debug(
                                logSystem,
                                logComponent,
                                'Shielding operation success ' +
                                    op.id +
                                    '  txid: ' +
                                    op.result.txid
                            );
                        }
                    } else if (op.status == 'executing') {
                        logger.debug(
                            logSystem,
                            logComponent,
                            'Shielding operation in progress ' + op.id
                        );
                    }
                });
                // if there are no completed operations
                if (batchRPC.length <= 0) {
                    opidTimeout = setTimeout(checkOpids, opid_interval);
                    return;
                }
                // clear results for completed operations
                daemon.batchCmd(batchRPC, function (error: any, results: any) {
                    if (error || !results) {
                        opidTimeout = setTimeout(checkOpids, opid_interval);
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with RPC call z_getoperationresult ' +
                                JSON.stringify(error)
                        );
                        return;
                    }
                    // check result execution_secs vs pool_config
                    results.forEach(function (result: any, i: any) {
                        if (
                            result.result[i] &&
                            parseFloat(result.result[i].execution_secs || 0) >
                                shielding_interval
                        ) {
                            logger.warning(
                                logSystem,
                                logComponent,
                                'Warning, walletInverval shorter than opid execution time of ' +
                                    result.result[i].execution_secs +
                                    ' secs.'
                            );
                        }
                    });
                    // keep checking operation ids
                    opidTimeout = setTimeout(checkOpids, opid_interval);
                });
            };
            // check for completed operation ids
            daemon.cmd(
                'z_getoperationstatus',
                null,
                function (result: any) {
                    let err = false;
                    if (result.error) {
                        err = true;
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with RPC call z_getoperationstatus ' +
                                JSON.stringify(result.error)
                        );
                    } else if (result.response) {
                        checkOpIdSuccessAndGetResult(result.response);
                    } else {
                        err = true;
                        logger.error(
                            logSystem,
                            logComponent,
                            'No response from z_getoperationstatus RPC call.'
                        );
                    }
                    if (err === true) {
                        opidTimeout = setTimeout(checkOpids, opid_interval);
                        if (opidCount !== 0) {
                            opidCount = 0;
                            opids = [];
                            logger.warning(
                                logSystem,
                                logComponent,
                                'Clearing operation ids due to RPC call errors.'
                            );
                        }
                    }
                },
                true,
                true
            );
        };
        opidTimeout = setTimeout(checkOpids, opid_interval);
    }

    // magnitude is only known once getBalance() has probed the daemon, so the
    // helpers read it lazily through the getter.
    const { satoshisToCoins, coinsToSatoshies, coinsRound } = createCoinAmounts(
        () => magnitude
    );

    function checkForDuplicateBlockHeight(rounds: any, height: any) {
        let count = 0;
        for (let i = 0; i < rounds.length; i++) {
            if (rounds[i].height == height) count++;
        }
        return count > 1;
    }

    // "Orphan" and "not found" are final only when the daemon is far past that
    // height. It may have started again just now and not have come there yet
    // (the block was taken by another daemon of the pool, or after a crash its
    // wallet is ahead of its chain), or follow another branch for some blocks.
    // Before that, no block of this height is mature anyway.
    function isFinal(round: any, daemonHeight: any) {
        return daemonHeight - round.height >= 100;
    }

    const ask = (method: string, params: any[]): Promise<any> =>
        new Promise((resolve, reject) =>
            daemon.cmd(
                method,
                params,
                ({ error, response }: any) =>
                    error
                        ? reject(
                              Object.assign(
                                  new Error(
                                      method +
                                          ': ' +
                                          (error.message ||
                                              JSON.stringify(error))
                                  ),
                                  { code: error.code }
                              )
                          )
                        : resolve(response),
                true
            )
        );

    // Those of the transactions that the books have: in the payments since that
    // time, and a day before it, as clocks differ. Redis looks for them itself,
    // and only their ids come back: a year of books is megabytes.
    const inBooks = async (txids: string[], since: number) =>
        new Set<string>(
            (await sendRawCommand(redisClient, [
                'EVAL',
                `local asked, found = {}, {}
                for i = 2, #ARGV do asked[ARGV[i]] = true end
                for _, record in ipairs(redis.call('ZRANGEBYSCORE', KEYS[1], ARGV[1], '+inf')) do
                    local txid = string.match(record, '"txid"%s*:%s*"([^"]*)"')
                    if asked[txid or ''] then table.insert(found, txid) end
                end
                return found`,
                '1',
                coin + ':payments',
                String((since - 86400) * 1000),
                ...txids
            ])) as any
        );

    // The payment on its way, if the wallet has sent it: its txid. It is known by
    // what it pays to whom, and the books do not have it: payments before it may
    // have paid the same.
    async function findSent({ height, payment }: Sending) {
        const { transactions } = await ask('listsinceblock', [
            await ask('getblockhash', [Math.max(height - 100, 0)])
        ]);
        const sent: Record<string, string[]> = {};
        let since = Infinity;
        for (const entry of transactions)
            if (
                entry.category === 'send' &&
                entry.confirmations >= 0 &&
                !entry.abandoned
            ) {
                (sent[entry.txid] ??= []).push(
                    entry.address + ' ' + coinsRound(-entry.amount)
                );
                since = Math.min(since, entry.time);
            }
        const txids = Object.keys(sent);
        if (!txids.length) return undefined;
        const booked = await inBooks(txids, since);
        const unknown = txids.filter((txid) => !booked.has(txid));
        if (!unknown.length) return undefined;

        const asked: string[] = [];
        for (const miner in payment.amounts) {
            // the daemon may write the address in another way than the miner
            const { address = miner } = await ask('validateaddress', [miner]);
            asked.push(address + ' ' + payment.amounts[miner]);
        }
        const all = asked.sort().join();
        const it = unknown.find((txid) => sent[txid].sort().join() === all);
        // The wallet does not show what it takes for its own change, also when
        // a miner is paid there
        const part = unknown.find((txid) =>
            sent[txid].some((output) => asked.includes(output))
        );
        if (!it && part)
            throw new Error(
                `${part} is not in the books, and pays a part of it, or more ` +
                    '(docs/guide.md, "When the answer to a payment is lost")'
            );
        return it;
    }

    // The last payment, when the books do not have it yet: the answer to sendmany
    // was lost, or the process ended before they were written. True when that is
    // settled, and payments can go on.
    async function settleLastPayment() {
        const sending = await readSending(redisClient, coin);
        if (!sending) return true;
        const { payment } = sending;
        // it has its txid when an operator has found it (docs/guide.md)
        if (!payment.txid) {
            if (sending.daemon !== paymentDaemon) {
                logger.error(
                    logSystem,
                    logComponent,
                    `Only the wallet of ${sending.daemon} knows whether the last payment was sent: ` +
                        'no payments until that is the payment daemon again (docs/guide.md, ' +
                        '"When the answer to a payment is lost")'
                );
                return false;
            }
            // first, so that it is not ahead of the wallet
            const daemonHeight = await ask('getblockcount', []);
            const txid = await findSent(sending);
            if (!txid && !isFinal(sending, daemonHeight)) {
                logger.warning(
                    logSystem,
                    logComponent,
                    'Nobody knows yet whether the last payment was sent, and the wallet does not have it: ' +
                        `no payments until block ${sending.height + 100}, the daemon is at ${daemonHeight}`
                );
                return false;
            }
            if (!txid) {
                await dropSending(redisClient, coin, sending);
                logger.warning(
                    logSystem,
                    logComponent,
                    'The last payment was not sent: the wallet does not have it 100 blocks later. It is made again'
                );
                return true;
            }
            payment.txid = txid;
        }
        await book(sending);
        logger.special(
            logSystem,
            logComponent,
            'The last payment was sent, and is in the books now; txid: ' +
                payment.txid
        );
        return true;
    }

    // Payments that the books have, and that never went out. The daemon names the
    // transaction as soon as its wallet has made it, also when the node refuses
    // it right after that (a fee over -maxtxfee, for one): only its own log says
    // so, and the miners never get it. So the node gets it once more, as it is.
    // With the same txid and the same inputs, nobody is paid twice. One that the
    // books do not have is left alone: a later run pays those miners. False when
    // one of the books is still not out.
    async function sendAgain() {
        const tip = await ask('getblockhash', [await ask('getblockcount', [])]);
        const { transactions } = await ask('listsinceblock', [tip]);
        const missing = new Map<string, number>();
        for (const entry of transactions)
            if (
                entry.category === 'send' &&
                entry.confirmations === 0 &&
                !entry.abandoned
            )
                missing.set(entry.txid, entry.time);
        if (missing.size)
            for (const txid of await ask('getrawmempool', []))
                missing.delete(txid);
        if (!missing.size) return true;

        const booked = await inBooks(
            [...missing.keys()],
            Math.min(...missing.values())
        );
        let allOut = true;
        // the oldest first: another one may spend its change
        for (const [txid] of [...missing].sort((a, b) => a[1] - b[1])) {
            if (!booked.has(txid)) continue;
            try {
                const tx = await ask('gettransaction', [txid]);
                // a block, or abandontransaction, while the lists were read
                if (
                    tx.confirmations ||
                    tx.details.some((d: any) => d.abandoned)
                )
                    continue;
                if (!tx.hex) throw new Error('the daemon does not show it');
                let pays = 0;
                for (const { category, amount } of tx.details)
                    if (category === 'send') pays += Math.abs(amount);
                // a high fee is allowed, but not any fee
                if (!(Math.abs(tx.fee) <= pays * 0.01))
                    throw new Error(
                        `its fee of ${tx.fee} is more than 1 % of the ${pays} that it pays`
                    );
                await sendWithAnyFee(tx.hex);
                logger.special(
                    logSystem,
                    logComponent,
                    'Sent a payment again that had not gone out; txid: ' + txid
                );
            } catch (error: any) {
                allOut = false;
                logger.error(
                    logSystem,
                    logComponent,
                    `The payment ${txid} is in the books, but has not gone out ` +
                        '(docs/guide.md, "When a payment does not go out"): ' +
                        error.message
                );
            }
        }
        return allOut;
    }

    // sendrawtransaction, with any fee: the highest fee rate has been its second
    // parameter since 0.19 (0 for none), before that it was true, and old
    // daemons have no such limit.
    async function sendWithAnyFee(hex: string) {
        for (const any of [[0], [true]])
            try {
                return await ask('sendrawtransaction', [hex, ...any]);
            } catch (error: any) {
                // -3: not of that type, -1: the help text
                if (error.code !== -3 && error.code !== -1) throw error;
            }
        return ask('sendrawtransaction', [hex]);
    }

    const book = (sending: Sending) =>
        bookSending(redisClient, coin, sending, (message) =>
            logger.error(logSystem, logComponent, message)
        );

    /* Deal with numbers in smallest possible units (satoshis) as much as possible. This greatly helps with accuracy
       when rounding and whatnot. When we are storing numbers for only humans to see, store in whole coin units. */

    const processPayments = function () {
        const startPaymentProcess = Date.now();

        // how far the daemon has come, as it says in this run
        let daemonHeight: any;
        // how many payments the books had when this run read them
        let paymentsBefore: any;
        // the wallet has less than it owes: this run pays nobody
        let shortOfFunds = false;

        let timeSpentRPC = 0;
        let timeSpentRedis = 0;

        let startTimeRedis: any;
        let startTimeRPC: any;

        const startRedisTimer = function () {
            startTimeRedis = Date.now();
        };
        const endRedisTimer = function () {
            timeSpentRedis += Date.now() - startTimeRedis;
        };

        const startRPCTimer = function () {
            startTimeRPC = Date.now();
        };
        const endRPCTimer = function () {
            timeSpentRPC += Date.now() - startTimeRPC;
        };

        // PPLNS: load the per-block share-log snapshots and resolve the window
        // (pplnsN x current networkDiff) into per-round { worker -> windowDiff }
        // maps, keyed by block height. Returns null (and a no-op) for every
        // non-PPLNS mode. The window is sized by the *current* cached
        // networkDiff; an off-by-a-little network difficulty only shifts which
        // shares fall in the window, never the total reward paid (the full block
        // reward is always distributed proportionally among the window).
        const loadPplnsTotals = async function (rounds: any) {
            if (!pplnsWindowActive) return null;
            const networkDiff =
                parseFloat(
                    (await redisClient.hGet(
                        coin + ':stats',
                        'networkDiff'
                    )) as any
                ) || 0;
            // windowDiff must be on the same (stratum) scale as the
            // shareData.difficulty stored in the window log, i.e. raw
            // daemon networkDiff x the algo multiplier — same scaling as
            // the PPS basePPS. Without it the window is multiplier-times
            // too small on non-sha256 algos (e.g. 65536x on yespower),
            // collapsing to just the newest share and paying ~the whole
            // block to one miner.
            const windowDiff = pplnsWindowDiff(
                pplnsWindowN,
                networkDiff,
                algoMultiplier
            );
            const byHeight: any = {};
            for (const r of rounds) {
                const key = coin + ':shares:pplnsRound' + r.height;
                const shares = await readPplnsWindow(
                    (start, stop) => redisClient.lRange(key, start, stop),
                    windowDiff
                ).catch((error: any) => {
                    throw new Error(key + ': ' + error.message, {
                        cause: error
                    });
                });
                byHeight[r.height] = pplnsShareTotals(
                    shares,
                    windowDiff
                ).totals;
            }
            return byHeight;
        };

        // The Redis commands for what a run has found out, and for the payments
        // that it makes.
        const booksOf = function (workers: any, rounds: any) {
            let totalPaid: any = parseFloat(0 as any);

            const immatureUpdateCommands: any = [];
            const balanceUpdateCommands: any = [];
            const workerPayoutsCommand: any = [];

            // update worker paid/balance stats
            for (const w in workers) {
                const worker = workers[w];
                // update balances
                if ((worker.balanceChange || 0) !== 0) {
                    balanceUpdateCommands.push([
                        'hincrbyfloat',
                        coin + ':balances',
                        w,
                        satoshisToCoins(worker.balanceChange)
                    ]);
                }
                // update payouts (a debt takes off what was booked
                // by hand for the payment that made it)
                if ((worker.sent || 0) !== 0) {
                    workerPayoutsCommand.push([
                        'hincrbyfloat',
                        coin + ':payouts',
                        w,
                        coinsRound(worker.sent)
                    ]);
                    totalPaid = coinsRound(totalPaid + worker.sent);
                }
                // update immature balances
                if ((worker.immature || 0) > 0) {
                    immatureUpdateCommands.push([
                        'hset',
                        coin + ':immature',
                        w,
                        worker.immature
                    ]);
                } else {
                    immatureUpdateCommands.push([
                        'hset',
                        coin + ':immature',
                        w,
                        0
                    ]);
                }
            }

            const movePendingCommands: any = [];
            const confirmedBlocks: string[] = [];
            const roundsToDelete: any = [];
            const orphanMergeCommands: any = [];

            const confirmsUpdate: any = [];
            const confirmsToDelete: any = [];

            const moveSharesToCurrent = function (r: any) {
                const workerShares = r.workerShares;
                if (workerShares != null) {
                    logger.warning(
                        logSystem,
                        logComponent,
                        'Moving shares from orphaned block ' +
                            r.height +
                            ' to current round.'
                    );
                    Object.keys(workerShares).forEach(function (worker) {
                        orphanMergeCommands.push([
                            'hincrbyfloat',
                            coin + ':shares:roundCurrent',
                            worker,
                            workerShares[worker]
                        ]);
                    });
                }
            };

            rounds.forEach(function (r: any) {
                switch (r.category) {
                    case 'kicked':
                    case 'orphan':
                        confirmsToDelete.push([
                            'hdel',
                            coin + ':blocksPendingConfirms',
                            r.blockHash
                        ]);
                        movePendingCommands.push([
                            'smove',
                            coin + ':blocksPending',
                            coin + ':blocksKicked',
                            r.serialized
                        ]);
                        if (r.canDeleteShares) {
                            moveSharesToCurrent(r);
                            roundsToDelete.push(
                                coin + ':shares:round' + r.height
                            );
                            roundsToDelete.push(
                                coin + ':shares:times' + r.height
                            );
                            if (pplnsWindowActive)
                                roundsToDelete.push(
                                    coin + ':shares:pplnsRound' + r.height
                                );
                        }
                        return;
                    case 'immature':
                        confirmsUpdate.push([
                            'hset',
                            coin + ':blocksPendingConfirms',
                            r.blockHash,
                            r.confirmations || 0
                        ]);
                        return;
                    case 'generate':
                        confirmsToDelete.push([
                            'hdel',
                            coin + ':blocksPendingConfirms',
                            r.blockHash
                        ]);
                        movePendingCommands.push([
                            'smove',
                            coin + ':blocksPending',
                            coin + ':blocksConfirmed',
                            r.serialized
                        ]);
                        confirmedBlocks.push(r.serialized);
                        roundsToDelete.push(coin + ':shares:round' + r.height);
                        roundsToDelete.push(coin + ':shares:times' + r.height);
                        if (pplnsWindowActive)
                            roundsToDelete.push(
                                coin + ':shares:pplnsRound' + r.height
                            );
                        return;
                }
            });

            movePendingCommands.push(
                ...recentConfirmedCommands(coin, confirmedBlocks)
            );

            let finalRedisCommands: any = [];

            if (movePendingCommands.length > 0)
                finalRedisCommands =
                    finalRedisCommands.concat(movePendingCommands);

            if (orphanMergeCommands.length > 0)
                finalRedisCommands =
                    finalRedisCommands.concat(orphanMergeCommands);

            if (immatureUpdateCommands.length > 0)
                finalRedisCommands = finalRedisCommands.concat(
                    immatureUpdateCommands
                );

            if (balanceUpdateCommands.length > 0)
                finalRedisCommands = finalRedisCommands.concat(
                    balanceUpdateCommands
                );

            if (workerPayoutsCommand.length > 0)
                finalRedisCommands =
                    finalRedisCommands.concat(workerPayoutsCommand);

            if (roundsToDelete.length > 0)
                finalRedisCommands.push(['del'].concat(roundsToDelete));

            if (confirmsUpdate.length > 0)
                finalRedisCommands = finalRedisCommands.concat(confirmsUpdate);

            if (confirmsToDelete.length > 0)
                finalRedisCommands =
                    finalRedisCommands.concat(confirmsToDelete);

            if (totalPaid !== 0)
                finalRedisCommands.push([
                    'hincrbyfloat',
                    coin + ':stats',
                    'totalPaid',
                    totalPaid
                ]);

            return finalRedisCommands;
        };

        async.waterfall(
            [
                /*
                Step 0 - find out what became of the last payment, when the books
                         do not have it yet
            */
                function (callback: any) {
                    settleLastPayment().then(
                        function (settled) {
                            callback(settled ? null : true);
                        },
                        function (error: any) {
                            logger.error(
                                logSystem,
                                logComponent,
                                'Could not find out what became of the last payment, nothing is done in this run: ' +
                                    error.message
                            );
                            callback(true);
                        }
                    );
                },

                /*
                Step 1 - build workers and rounds objects from redis
                         * removes duplicate block submissions from redis
            */
                function (callback: any) {
                    startRedisTimer();
                    redisClient
                        .multi()
                        .hGetAll(coin + ':balances')
                        .sMembers(coin + ':blocksPending')
                        .zCard(coin + ':payments')
                        .exec()
                        .then(
                            function (results: any) {
                                endRedisTimer();
                                paymentsBefore = results[2];
                                // build workers object from :balances
                                const workers: any = {};
                                for (const w in results[0]) {
                                    // Redis could not take a payment off it
                                    if (!DECIMAL.test(results[0][w])) {
                                        logger.error(
                                            logSystem,
                                            logComponent,
                                            'The balance of ' +
                                                w +
                                                ' in ' +
                                                coin +
                                                ':balances is no number (' +
                                                results[0][w] +
                                                '): no payments until it is put right'
                                        );
                                        callback(true);
                                        return;
                                    }
                                    workers[w] = {
                                        balance: coinsToSatoshies(
                                            parseFloat(results[0][w])
                                        )
                                    };
                                }
                                // build rounds object from :blocksPending
                                let rounds: any = results[1].map(function (
                                    r: any
                                ) {
                                    const details = r.split(':');
                                    return {
                                        blockHash: details[0],
                                        txHash: details[1],
                                        height: details[2],
                                        minedby: details[3],
                                        time: details[4],
                                        duplicate: false,
                                        serialized: r
                                    };
                                });
                                /* sort rounds by block hieght to pay in order */
                                rounds.sort(function (a: any, b: any) {
                                    return a.height - b.height;
                                });
                                // find duplicate blocks by height
                                // this can happen when two or more solutions are submitted at the same block height
                                let duplicateFound = false;
                                for (let i = 0; i < rounds.length; i++) {
                                    if (
                                        checkForDuplicateBlockHeight(
                                            rounds,
                                            rounds[i].height
                                        ) === true
                                    ) {
                                        rounds[i].duplicate = true;
                                        duplicateFound = true;
                                    }
                                }
                                // handle duplicates if needed
                                if (duplicateFound) {
                                    const dups = rounds.filter(function (
                                        round: any
                                    ) {
                                        return round.duplicate;
                                    });
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        'Duplicate pending blocks found: ' +
                                            JSON.stringify(dups)
                                    );
                                    // attempt to find the invalid duplicates
                                    const rpcDupCheck = dups.map(function (
                                        r: any
                                    ) {
                                        return ['getblock', [r.blockHash]];
                                    });
                                    // how far the daemon has come
                                    rpcDupCheck.unshift(['getblockcount', []]);
                                    startRPCTimer();
                                    daemon.batchCmd(
                                        rpcDupCheck,
                                        function (error: any, blocks: any) {
                                            endRPCTimer();
                                            if (error || !blocks) {
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Error with duplicate block check rpc call getblock ' +
                                                        JSON.stringify(error)
                                                );
                                                callback(true);
                                                return;
                                            }
                                            const daemonHeight =
                                                blocks.shift().result;
                                            // look for the invalid duplicate block
                                            const validBlocks: any = {}; // hashtable for unique look up
                                            const invalidBlocks: any = []; // array for redis work
                                            blocks.forEach(function (
                                                block: any,
                                                i: any
                                            ) {
                                                if (
                                                    !isFinal(
                                                        dups[i],
                                                        daemonHeight
                                                    )
                                                )
                                                    return;
                                                if (block && block.result) {
                                                    // invalid duplicate submit blocks have negative confirmations
                                                    if (
                                                        block.result
                                                            .confirmations <= 0
                                                    ) {
                                                        logger.warning(
                                                            logSystem,
                                                            logComponent,
                                                            'Remove invalid duplicate block ' +
                                                                block.result
                                                                    .height +
                                                                ' > ' +
                                                                block.result
                                                                    .hash
                                                        );
                                                        // move from blocksPending to blocksDuplicate...
                                                        invalidBlocks.push([
                                                            'smove',
                                                            coin +
                                                                ':blocksPending',
                                                            coin +
                                                                ':blocksDuplicate',
                                                            dups[i].serialized
                                                        ]);
                                                    } else {
                                                        // block must be valid, make sure it is unique
                                                        if (
                                                            validBlocks.hasOwnProperty(
                                                                dups[i]
                                                                    .blockHash
                                                            )
                                                        ) {
                                                            // not unique duplicate block
                                                            logger.warning(
                                                                logSystem,
                                                                logComponent,
                                                                'Remove non-unique duplicate block ' +
                                                                    block.result
                                                                        .height +
                                                                    ' > ' +
                                                                    block.result
                                                                        .hash
                                                            );
                                                            // move from blocksPending to blocksDuplicate...
                                                            invalidBlocks.push([
                                                                'smove',
                                                                coin +
                                                                    ':blocksPending',
                                                                coin +
                                                                    ':blocksDuplicate',
                                                                dups[i]
                                                                    .serialized
                                                            ]);
                                                        } else {
                                                            // keep unique valid block
                                                            validBlocks[
                                                                dups[
                                                                    i
                                                                ].blockHash
                                                            ] =
                                                                dups[
                                                                    i
                                                                ].serialized;
                                                            logger.debug(
                                                                logSystem,
                                                                logComponent,
                                                                'Keep valid duplicate block ' +
                                                                    block.result
                                                                        .height +
                                                                    ' > ' +
                                                                    block.result
                                                                        .hash
                                                            );
                                                        }
                                                    }
                                                } else if (
                                                    block &&
                                                    block.error &&
                                                    block.error.code === -5
                                                ) {
                                                    // Block not found, move to blocksDuplicate
                                                    logger.warning(
                                                        logSystem,
                                                        logComponent,
                                                        'Remove invalid duplicate block: ' +
                                                            dups[i].blockHash
                                                    );
                                                    invalidBlocks.push([
                                                        'smove',
                                                        coin + ':blocksPending',
                                                        coin +
                                                            ':blocksDuplicate',
                                                        dups[i].serialized
                                                    ]);
                                                }
                                            });
                                            // no block of a height is on the chain: the first one goes
                                            // the way of every lost block, which gives the shares back
                                            dups.forEach(function (r: any) {
                                                const same = dups.filter(
                                                    (d: any) =>
                                                        d.height === r.height
                                                );
                                                const lost =
                                                    invalidBlocks.filter(
                                                        (command: any) =>
                                                            same.some(
                                                                (d: any) =>
                                                                    d.serialized ===
                                                                    command[3]
                                                            )
                                                    );
                                                if (
                                                    same[0] === r &&
                                                    lost.length === same.length
                                                ) {
                                                    r.duplicate = false;
                                                    invalidBlocks.splice(
                                                        invalidBlocks.indexOf(
                                                            lost[0]
                                                        ),
                                                        1
                                                    );
                                                }
                                            });
                                            // filter out all duplicates to prevent double payments
                                            rounds = rounds.filter(function (
                                                round: any
                                            ) {
                                                return !round.duplicate;
                                            });
                                            // if we detected the invalid duplicates, move them
                                            if (invalidBlocks.length > 0) {
                                                // move invalid duplicate blocks in redis
                                                startRedisTimer();
                                                execCommands(
                                                    redisClient,
                                                    invalidBlocks
                                                ).then(
                                                    function () {
                                                        endRedisTimer();
                                                        // continue payments normally
                                                        callback(
                                                            null,
                                                            workers,
                                                            rounds
                                                        );
                                                    },
                                                    function (error: any) {
                                                        endRedisTimer();
                                                        logger.error(
                                                            logSystem,
                                                            logComponent,
                                                            'Error could not move invalid duplicate blocks in redis ' +
                                                                JSON.stringify(
                                                                    error.message
                                                                )
                                                        );
                                                        // continue payments normally
                                                        callback(
                                                            null,
                                                            workers,
                                                            rounds
                                                        );
                                                    }
                                                );
                                            } else {
                                                // notify pool owner that we are unable to find the invalid duplicate blocks, manual intervention required...
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Unable to detect invalid duplicate blocks, duplicate block payments on hold.'
                                                );
                                                // continue payments normally
                                                callback(null, workers, rounds);
                                            }
                                        }
                                    );
                                } else {
                                    // no duplicates, continue payments normally
                                    callback(null, workers, rounds);
                                }
                            },
                            function (error: any) {
                                endRedisTimer();
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Could not get blocks from redis ' +
                                        JSON.stringify(error.message)
                                );
                                callback(true);
                            }
                        );
                },

                /*
                Step 2 - check if mined block coinbase tx are ready for payment
                         * adds block reward to rounds object
                         * adds block confirmations count to rounds object
            */
                function (workers: any, rounds: any, callback: any) {
                    // get pending block tx details
                    const batchRPCcommand = rounds.map(function (r: any) {
                        return ['gettransaction', [r.txHash]];
                    });
                    // which block its chain has at the height of each of them
                    rounds.forEach(function (r: any) {
                        batchRPCcommand.push([
                            'getblockhash',
                            [parseInt(r.height)]
                        ]);
                    });
                    // how far the daemon has come: first, so that it is not
                    // ahead of the answers
                    batchRPCcommand.unshift(['getblockcount', []]);
                    // get account address (not implemented at this time)
                    batchRPCcommand.push(['getaccount', [poolOptions.address]]);

                    startRPCTimer();
                    daemon.batchCmd(
                        batchRPCcommand,
                        function (error: any, txDetails: any) {
                            endRPCTimer();
                            if (error || !txDetails) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Check finished - daemon rpc error with batch gettransactions ' +
                                        JSON.stringify(error)
                                );
                                callback(true);
                                return;
                            }
                            daemonHeight = txDetails.shift().result;
                            if (!Number.isInteger(daemonHeight)) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'The daemon does not say how far it is: nothing is done in this run'
                                );
                                callback(true);
                                return;
                            }
                            const chain = txDetails.splice(
                                rounds.length,
                                rounds.length
                            );

                            let addressAccount = '';

                            // check for transaction errors and generated coins
                            txDetails.forEach(function (tx: any, i: any) {
                                if (i === txDetails.length - 1) {
                                    if (
                                        tx.result &&
                                        tx.result.toString().length > 0
                                    ) {
                                        addressAccount = tx.result.toString();
                                    }
                                    return;
                                }
                                const round = rounds[i];
                                // update confirmations for round
                                //round.confirmations = parseInt((tx.result.confirmations || 0));
                                // look for transaction errors
                                if (tx.error && tx.error.code === -5) {
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        'Daemon reports invalid transaction: ' +
                                            round.txHash
                                    );
                                    round.category = 'kicked';
                                    return;
                                } else if (tx.error || !tx.result) {
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Odd error with gettransaction ' +
                                            round.txHash +
                                            ' ' +
                                            JSON.stringify(tx)
                                    );
                                    return;
                                } else if (
                                    !tx.result.details ||
                                    (tx.result.details &&
                                        tx.result.details.length === 0)
                                ) {
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        'Daemon reports no details for transaction: ' +
                                            round.txHash
                                    );
                                    round.category = 'kicked';
                                    return;
                                }
                                // update confirmations for round
                                round.confirmations = parseInt(
                                    tx.result.confirmations || 0
                                );
                                // get the coin base generation tx
                                let generationTx = tx.result.details.filter(
                                    function (tx: any) {
                                        return (
                                            tx.address === poolOptions.address
                                        );
                                    }
                                )[0];
                                if (
                                    !generationTx &&
                                    tx.result.details.length === 1
                                ) {
                                    generationTx = tx.result.details[0];
                                }
                                if (!generationTx) {
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Missing output details to pool address for transaction ' +
                                            round.txHash
                                    );
                                    return;
                                }
                                // get transaction category for round
                                round.category = generationTx.category;
                                // get reward for newly generated blocks
                                if (
                                    round.category === 'generate' ||
                                    round.category === 'immature'
                                ) {
                                    round.reward = coinsRound(
                                        parseFloat(
                                            generationTx.amount ||
                                                generationTx.value
                                        )
                                    );
                                }
                            });

                            const canDeleteShares = function (r: any) {
                                for (let i = 0; i < rounds.length; i++) {
                                    const compareR = rounds[i];
                                    if (
                                        compareR.height === r.height &&
                                        compareR.category !== 'kicked' &&
                                        compareR.category !== 'orphan' &&
                                        compareR.serialized !== r.serialized
                                    ) {
                                        return false;
                                    }
                                }
                                return true;
                            };

                            // only pay max blocks at a time
                            let payingBlocks = 0;
                            rounds = rounds.filter(function (r: any, i: any) {
                                switch (r.category) {
                                    case 'orphan':
                                    case 'kicked':
                                        // it stays pending until then, and as
                                        // long as the chain has it
                                        if (
                                            !isFinal(r, daemonHeight) ||
                                            chain[i].error
                                        )
                                            return false;
                                        if (chain[i].result === r.blockHash) {
                                            logger.error(
                                                logSystem,
                                                logComponent,
                                                'Block ' +
                                                    r.height +
                                                    ' is on the chain, but the wallet does not know its reward: ' +
                                                    r.txHash
                                            );
                                            return false;
                                        }
                                        r.canDeleteShares = canDeleteShares(r);
                                    case 'immature':
                                        return true;
                                    case 'generate':
                                        payingBlocks++;
                                        // if over maxBlocksPerPayment...
                                        // change category to immature to prevent payment
                                        // and to keep track of confirmations/immature balances
                                        if (payingBlocks > maxBlocksPerPayment)
                                            r.category = 'immature';
                                        return true;
                                    default:
                                        return false;
                                }
                            });

                            // continue to next step in waterfall (loading the
                            // PPLNS window snapshots first when in pplns mode)
                            startRedisTimer();
                            loadPplnsTotals(rounds).then(
                                function (pplnsTotals: any) {
                                    endRedisTimer();
                                    callback(
                                        null,
                                        workers,
                                        rounds,
                                        addressAccount,
                                        pplnsTotals
                                    );
                                },
                                function (error: any) {
                                    endRedisTimer();
                                    // not the round shares instead: they
                                    // split the block in another way
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Could not read the PPLNS windows, nothing is done in this run: ' +
                                            error.message
                                    );
                                    callback(true);
                                }
                            );
                        }
                    );
                },

                /*
                Step 3 - lookup shares and calculate rewards
                         * pull pplnt times from redis
                         * pull shares from redis
                         * calculate rewards
                         * pplnt share reductions if needed
                         * for pplns, swap the per-round share hash for the
                           pre-resolved last-N-shares window totals
            */
                function (
                    workers: any,
                    rounds: any,
                    addressAccount: any,
                    pplnsTotals: any,
                    callback: any
                ) {
                    // pplnt times lookup
                    const timesMulti = redisClient.multi();
                    rounds.forEach(function (r: any) {
                        timesMulti.hGetAll(coin + ':shares:times' + r.height);
                    });
                    startRedisTimer();
                    timesMulti.exec().then(
                        function (allWorkerTimes: any) {
                            endRedisTimer();
                            // shares lookup
                            const sharesMulti = redisClient.multi();
                            rounds.forEach(function (r: any) {
                                sharesMulti.hGetAll(
                                    coin + ':shares:round' + r.height
                                );
                            });
                            startRedisTimer();
                            sharesMulti.exec().then(
                                function (allWorkerShares: any) {
                                    endRedisTimer();

                                    // PPLNS: for blocks we are about to pay or
                                    // mark immature, replace the per-round share
                                    // hash with the last-N-shares window totals
                                    // resolved in Step 2. Orphan/kicked rounds
                                    // keep their real round shares so the orphan
                                    // share merge-back is unaffected. A block
                                    // with an empty/missing snapshot (e.g. found
                                    // before pplns was enabled) falls back to
                                    // its round shares (prop-like) so it still
                                    // pays rather than being kicked.
                                    if (pplnsWindowActive && pplnsTotals) {
                                        rounds.forEach(function (
                                            r: any,
                                            i: any
                                        ) {
                                            if (
                                                r.category !== 'generate' &&
                                                r.category !== 'immature'
                                            )
                                                return;
                                            const totals =
                                                pplnsTotals[r.height];
                                            if (
                                                totals &&
                                                Object.keys(totals).length > 0
                                            ) {
                                                allWorkerShares[i] = totals;
                                            } else {
                                                logger.warning(
                                                    logSystem,
                                                    logComponent,
                                                    'PPLNS: no share-log window for round ' +
                                                        r.height +
                                                        ' — falling back to round shares for this block'
                                                );
                                            }
                                        });
                                    }

                                    // error detection
                                    let err: any = null;
                                    let performPayment = false;

                                    let notAddr = null;
                                    if (requireShielding === true) {
                                        notAddr = poolOptions.address;
                                    }

                                    // calculate what the pool owes its miners
                                    const feeSatoshi = coinsToSatoshies(fee);
                                    let totalOwed: any = parseInt(0 as any);
                                    for (let i = 0; i < rounds.length; i++) {
                                        // only pay generated blocks, not orphaned, kicked, immature.
                                        // The full block reward is counted (conservative): under
                                        // pps/dpps/fpps it stays in the float and under ppsplus the
                                        // subsidy stays in the wallet, but in every case the wallet
                                        // must hold the coins, so the funds check should require them.
                                        if (rounds[i].category == 'generate') {
                                            totalOwed =
                                                totalOwed +
                                                coinsToSatoshies(
                                                    rounds[i].reward
                                                ) -
                                                feeSatoshi;
                                        }
                                    }
                                    // also include balances owed
                                    for (const w in workers) {
                                        const worker = workers[w];
                                        totalOwed =
                                            totalOwed + (worker.balance || 0);
                                    }
                                    // check if we have enough tAddress funds to begin payment processing
                                    listUnspent(
                                        null,
                                        notAddr,
                                        minConfPayout,
                                        false,
                                        function (error: any, tBalance: any) {
                                            if (error) {
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Error checking pool balance before processing payments.'
                                                );
                                                return callback(true);
                                            } else if (
                                                // just enough does not pay the fee
                                                totalOwed > 0 &&
                                                tBalance <= totalOwed
                                            ) {
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Insufficient funds (' +
                                                        satoshisToCoins(
                                                            tBalance
                                                        ) +
                                                        ') to process payments (' +
                                                        satoshisToCoins(
                                                            totalOwed
                                                        ) +
                                                        '); possibly waiting for txs.'
                                                );
                                                shortOfFunds = true;
                                                performPayment = false;
                                            } else if (tBalance > totalOwed) {
                                                performPayment = true;
                                            }
                                            // just in case...
                                            if (totalOwed <= 0) {
                                                performPayment = false;
                                            }
                                            // if we can not perform payment
                                            if (performPayment === false) {
                                                // convert category generate to immature
                                                rounds = rounds.filter(
                                                    function (r: any) {
                                                        switch (r.category) {
                                                            case 'orphan':
                                                            case 'kicked':
                                                            case 'immature':
                                                                return true;
                                                            case 'generate':
                                                                r.category =
                                                                    'immature';
                                                                return true;
                                                            default:
                                                                return false;
                                                        }
                                                    }
                                                );
                                            }

                                            // handle rounds
                                            rounds.forEach(function (
                                                round: any,
                                                i: any
                                            ) {
                                                const workerShares =
                                                    allWorkerShares[i];
                                                if (!workerShares) {
                                                    err = true;
                                                    logger.warning(
                                                        logSystem,
                                                        logComponent,
                                                        'Remove no worker shares block for round: ' +
                                                            round.height +
                                                            ' blockHash: ' +
                                                            round.blockHash
                                                    );
                                                    const noWorkerSharesMoveCommand =
                                                        [
                                                            'smove',
                                                            coin +
                                                                ':blocksPending',
                                                            coin +
                                                                ':blocksKicked',
                                                            round.serialized
                                                        ];
                                                    startRedisTimer();
                                                    execCommands(redisClient, [
                                                        noWorkerSharesMoveCommand
                                                    ]).then(
                                                        function () {
                                                            endRedisTimer();
                                                            logger.debug(
                                                                logSystem,
                                                                logComponent,
                                                                'Removed no worker shares block: ' +
                                                                    round.blockHash
                                                            );
                                                        },
                                                        function (error: any) {
                                                            endRedisTimer();
                                                            logger.error(
                                                                logSystem,
                                                                logComponent,
                                                                'Error removing no worker shares block: ' +
                                                                    JSON.stringify(
                                                                        error.message
                                                                    )
                                                            );
                                                        }
                                                    );
                                                    return;
                                                }
                                                const workerTimes =
                                                    allWorkerTimes[i];

                                                switch (round.category) {
                                                    case 'kicked':
                                                    case 'orphan':
                                                        round.workerShares =
                                                            workerShares;
                                                        break;

                                                    /* calculate immature balances */
                                                    case 'immature': {
                                                        const feeSatoshi =
                                                            coinsToSatoshies(
                                                                fee
                                                            );
                                                        let immature: any =
                                                            coinsToSatoshies(
                                                                round.reward
                                                            );
                                                        let totalShares: any =
                                                            parseFloat(
                                                                0 as any
                                                            );
                                                        let sharesLost: any =
                                                            parseFloat(
                                                                0 as any
                                                            );

                                                        // adjust block immature .. tx fees
                                                        immature = Math.round(
                                                            immature -
                                                                feeSatoshi
                                                        );

                                                        // PPS+: only the tx-fee portion is owed to miners from a
                                                        // block (the subsidy is paid via accrual), so the immature
                                                        // estimate excludes the subsidy too.
                                                        if (ppsplusActive) {
                                                            immature =
                                                                Math.round(
                                                                    ppsPlusFeePart(
                                                                        coinsToSatoshies(
                                                                            round.reward
                                                                        ),
                                                                        coinsToSatoshies(
                                                                            ppsplusBlockReward
                                                                        ),
                                                                        feeSatoshi
                                                                    )
                                                                );
                                                        }

                                                        // find most time spent in this round by single worker
                                                        let maxTime: any = 0;
                                                        for (const workerAddress in workerTimes) {
                                                            if (
                                                                maxTime <
                                                                parseFloat(
                                                                    workerTimes[
                                                                        workerAddress
                                                                    ]
                                                                )
                                                            )
                                                                maxTime =
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            workerAddress
                                                                        ]
                                                                    );
                                                        }
                                                        // total up shares for round
                                                        for (const workerAddress in workerShares) {
                                                            const worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            let shares: any =
                                                                parseFloat(
                                                                    workerShares[
                                                                        workerAddress
                                                                    ] || 0
                                                                );
                                                            // if pplnt mode
                                                            if (
                                                                pplntEnabled ===
                                                                    true &&
                                                                maxTime > 0
                                                            ) {
                                                                const tshares =
                                                                    shares;
                                                                let lost: any =
                                                                    parseFloat(
                                                                        0 as any
                                                                    );
                                                                const address =
                                                                    workerAddress.split(
                                                                        '.'
                                                                    )[0];
                                                                if (
                                                                    workerTimes[
                                                                        address
                                                                    ] != null &&
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            address
                                                                        ]
                                                                    ) > 0
                                                                ) {
                                                                    const timePeriod =
                                                                        roundTo(
                                                                            parseFloat(
                                                                                workerTimes[
                                                                                    address
                                                                                ] ||
                                                                                    1
                                                                            ) /
                                                                                maxTime,
                                                                            2
                                                                        );
                                                                    if (
                                                                        timePeriod >
                                                                            0 &&
                                                                        timePeriod <
                                                                            pplntTimeQualify
                                                                    ) {
                                                                        lost =
                                                                            shares -
                                                                            shares *
                                                                                timePeriod;
                                                                        sharesLost +=
                                                                            lost;
                                                                        shares =
                                                                            Math.max(
                                                                                shares -
                                                                                    lost,
                                                                                0
                                                                            );
                                                                    }
                                                                }
                                                            }
                                                            worker.roundShares =
                                                                shares;
                                                            totalShares +=
                                                                shares;
                                                        }

                                                        //console.log('--IMMATURE DEBUG--------------');
                                                        //console.log('performPayment: '+performPayment);
                                                        //console.log('blockHeight: '+round.height);
                                                        //console.log('blockReward: '+Math.round(immature));
                                                        //console.log('blockConfirmations: '+round.confirmations);

                                                        // calculate rewards for round
                                                        let totalAmount = 0;
                                                        for (const workerAddress in workerShares) {
                                                            const worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            // solo: finder takes
                                                            // 100%, others 0.
                                                            // pps: matured reward
                                                            // goes to the pool
                                                            // float (miners are
                                                            // paid via accrual),
                                                            // so 0 here.
                                                            const percent =
                                                                soloEnabled
                                                                    ? workerAddress ===
                                                                      round.minedby
                                                                        ? 1.0
                                                                        : 0
                                                                    : blockToFloat
                                                                      ? 0
                                                                      : parseFloat(
                                                                            worker.roundShares
                                                                        ) /
                                                                        totalShares;
                                                            // calculate workers immature for this round
                                                            const workerImmatureTotal =
                                                                Math.round(
                                                                    immature *
                                                                        percent
                                                                );
                                                            worker.immature =
                                                                (worker.immature ||
                                                                    0) +
                                                                workerImmatureTotal;
                                                            totalAmount +=
                                                                workerImmatureTotal;
                                                        }

                                                        //console.log('----------------------------');
                                                        break;
                                                    }

                                                    /* calculate reward balances */
                                                    case 'generate': {
                                                        const feeSatoshi =
                                                            coinsToSatoshies(
                                                                fee
                                                            );
                                                        let reward: any =
                                                            coinsToSatoshies(
                                                                round.reward
                                                            );
                                                        let totalShares: any =
                                                            parseFloat(
                                                                0 as any
                                                            );
                                                        let sharesLost: any =
                                                            parseFloat(
                                                                0 as any
                                                            );

                                                        // adjust block reward .. tx fees
                                                        reward = Math.round(
                                                            reward - feeSatoshi
                                                        );

                                                        // PPS+: only the TX-FEE portion of the block is
                                                        // distributed to miners here (PPLNS-style). The subsidy
                                                        // stays in the wallet to back the PPS accrual that pays it
                                                        // per-share, so the apportioned amount is the fee part.
                                                        if (ppsplusActive) {
                                                            reward = Math.round(
                                                                ppsPlusFeePart(
                                                                    coinsToSatoshies(
                                                                        round.reward
                                                                    ),
                                                                    coinsToSatoshies(
                                                                        ppsplusBlockReward
                                                                    ),
                                                                    feeSatoshi
                                                                )
                                                            );
                                                        }

                                                        // D-PPS realized-luck input: the matured block reward
                                                        // (the gross coins the pool actually received this round,
                                                        // which under pps/dpps goes to the float) is accrued into
                                                        // coin:pps:stats.actualPending; the next accrual cycle
                                                        // folds it into the actualReward EMA. Once per matured
                                                        // round — the round leaves blocksPending after payout, so
                                                        // it is never double-counted.
                                                        if (
                                                            dppsActive &&
                                                            round.reward > 0
                                                        ) {
                                                            redisClient
                                                                .hIncrByFloat(
                                                                    coin +
                                                                        ':pps:stats',
                                                                    'actualPending',
                                                                    round.reward
                                                                )
                                                                .catch(
                                                                    function () {}
                                                                );
                                                        }

                                                        // FPPS fee sample: each matured block's tx-fee portion
                                                        // (gross coinbase minus the fixed subsidy) is accumulated
                                                        // as a pending sum + count; accruePPS folds it into the
                                                        // fee EMA that lifts the per-share rate. Once per matured
                                                        // round (it leaves blocksPending after payout).
                                                        if (
                                                            fppsActive &&
                                                            round.reward > 0
                                                        ) {
                                                            const fppsFee =
                                                                Math.max(
                                                                    0,
                                                                    round.reward -
                                                                        fppsBlockReward
                                                                );
                                                            redisClient
                                                                .multi()
                                                                .hIncrByFloat(
                                                                    coin +
                                                                        ':pps:stats',
                                                                    'feePending',
                                                                    fppsFee
                                                                )
                                                                .hIncrByFloat(
                                                                    coin +
                                                                        ':pps:stats',
                                                                    'feeBlocksPending',
                                                                    1
                                                                )
                                                                .exec()
                                                                .catch(
                                                                    function () {}
                                                                );
                                                        }

                                                        // SMPPS income: the matured block reward is the pool's
                                                        // realized income for the SMPPS family — add it to the
                                                        // release budget (accrueSMPPS only ever credits balances up
                                                        // to this). Once per matured round (leaves blocksPending
                                                        // after payout, so never double-counted).
                                                        if (
                                                            smppsFamilyActive &&
                                                            round.reward > 0
                                                        ) {
                                                            redisClient
                                                                .hIncrByFloat(
                                                                    coin +
                                                                        ':smpps:stats',
                                                                    'budget',
                                                                    round.reward
                                                                )
                                                                .catch(
                                                                    function () {}
                                                                );
                                                        }

                                                        // find most time spent in this round by single worker
                                                        let maxTime: any = 0;
                                                        for (const workerAddress in workerTimes) {
                                                            if (
                                                                maxTime <
                                                                parseFloat(
                                                                    workerTimes[
                                                                        workerAddress
                                                                    ]
                                                                )
                                                            )
                                                                maxTime =
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            workerAddress
                                                                        ]
                                                                    );
                                                        }
                                                        // total up shares for round
                                                        for (const workerAddress in workerShares) {
                                                            const worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            let shares: any =
                                                                parseFloat(
                                                                    workerShares[
                                                                        workerAddress
                                                                    ] || 0
                                                                );
                                                            // if pplnt mode
                                                            if (
                                                                pplntEnabled ===
                                                                    true &&
                                                                maxTime > 0
                                                            ) {
                                                                const tshares =
                                                                    shares;
                                                                let lost: any =
                                                                    parseFloat(
                                                                        0 as any
                                                                    );
                                                                const address =
                                                                    workerAddress.split(
                                                                        '.'
                                                                    )[0];
                                                                if (
                                                                    workerTimes[
                                                                        address
                                                                    ] != null &&
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            address
                                                                        ]
                                                                    ) > 0
                                                                ) {
                                                                    const timePeriod =
                                                                        roundTo(
                                                                            parseFloat(
                                                                                workerTimes[
                                                                                    address
                                                                                ] ||
                                                                                    1
                                                                            ) /
                                                                                maxTime,
                                                                            2
                                                                        );
                                                                    if (
                                                                        timePeriod >
                                                                            0 &&
                                                                        timePeriod <
                                                                            pplntTimeQualify
                                                                    ) {
                                                                        lost =
                                                                            shares -
                                                                            shares *
                                                                                timePeriod;
                                                                        sharesLost +=
                                                                            lost;
                                                                        shares =
                                                                            Math.max(
                                                                                shares -
                                                                                    lost,
                                                                                0
                                                                            );
                                                                        logger.warning(
                                                                            logSystem,
                                                                            logComponent,
                                                                            'PPLNT: Reduced shares for ' +
                                                                                workerAddress +
                                                                                ' round:' +
                                                                                round.height +
                                                                                ' maxTime:' +
                                                                                maxTime +
                                                                                'sec timePeriod:' +
                                                                                roundTo(
                                                                                    timePeriod,
                                                                                    6
                                                                                ) +
                                                                                ' shares:' +
                                                                                tshares +
                                                                                ' lost:' +
                                                                                lost +
                                                                                ' new:' +
                                                                                shares
                                                                        );
                                                                    }
                                                                    if (
                                                                        timePeriod >
                                                                        1.0
                                                                    ) {
                                                                        err = true;
                                                                        logger.error(
                                                                            logSystem,
                                                                            logComponent,
                                                                            'Time share period is greater than 1.0 for ' +
                                                                                workerAddress +
                                                                                ' round:' +
                                                                                round.height +
                                                                                ' blockHash:' +
                                                                                round.blockHash
                                                                        );
                                                                        return;
                                                                    }
                                                                    worker.timePeriod =
                                                                        timePeriod;
                                                                }
                                                            }
                                                            worker.roundShares =
                                                                shares;
                                                            worker.totalShares =
                                                                parseFloat(
                                                                    worker.totalShares ||
                                                                        0
                                                                ) + shares;
                                                            totalShares +=
                                                                shares;
                                                        }

                                                        //console.log('--REWARD DEBUG--------------');
                                                        //console.log('performPayment: '+performPayment);
                                                        //console.log('blockHeight: '+round.height);
                                                        //console.log('blockReward: ' + Math.round(reward));
                                                        //console.log('blockConfirmations: '+round.confirmations);

                                                        // calculate rewards for round
                                                        let totalAmount = 0;
                                                        for (const workerAddress in workerShares) {
                                                            const worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            // solo: finder takes
                                                            // 100%, others 0.
                                                            // pps: matured reward
                                                            // goes to the pool
                                                            // float (miners are
                                                            // paid via accrual),
                                                            // so 0 here.
                                                            const percent =
                                                                soloEnabled
                                                                    ? workerAddress ===
                                                                      round.minedby
                                                                        ? 1.0
                                                                        : 0
                                                                    : blockToFloat
                                                                      ? 0
                                                                      : parseFloat(
                                                                            worker.roundShares
                                                                        ) /
                                                                        totalShares;
                                                            if (percent > 1.0) {
                                                                err = true;
                                                                logger.error(
                                                                    logSystem,
                                                                    logComponent,
                                                                    'Share percent is greater than 1.0 for ' +
                                                                        workerAddress +
                                                                        ' round:' +
                                                                        round.height +
                                                                        ' blockHash:' +
                                                                        round.blockHash
                                                                );
                                                                return;
                                                            }
                                                            // calculate workers reward for this round
                                                            const workerRewardTotal =
                                                                Math.round(
                                                                    reward *
                                                                        percent
                                                                );
                                                            worker.reward =
                                                                (worker.reward ||
                                                                    0) +
                                                                workerRewardTotal;
                                                            totalAmount +=
                                                                workerRewardTotal;
                                                        }

                                                        //console.log('----------------------------');
                                                        break;
                                                    }
                                                }
                                            });

                                            // if there was no errors
                                            if (err === null) {
                                                callback(
                                                    null,
                                                    workers,
                                                    rounds,
                                                    addressAccount
                                                );
                                            } else {
                                                // some error, stop waterfall
                                                callback(true);
                                            }
                                        }
                                    ); // end funds check
                                },
                                function () {
                                    endRedisTimer();
                                    callback(
                                        'Check finished - redis error with multi get rounds share'
                                    );
                                }
                            ); // end share lookup
                        },
                        function () {
                            endRedisTimer();
                            callback(
                                'Check finished - redis error with multi get rounds time'
                            );
                        }
                    ); // end time lookup
                },

                /*
               Step 4 - Generate RPC commands to send payments
               When deciding the sent balance, it the difference should be -1*amount they had in db,
               If not sending the balance, the differnce should be +(the amount they earned this round)
            */
                function (
                    workers: any,
                    rounds: any,
                    addressAccount: any,
                    callback: any
                ) {
                    // one more for each time that the rewards are decreased
                    let tries = 1;
                    // what the daemon calls the addresses, once it has
                    // refused a payment: null for one that is none
                    let payees: Record<string, string | null> | null = null;
                    const addressOf = function (w: string) {
                        const address = payoutAddress(w);
                        return address && payees && address in payees
                            ? payees[address]
                            : address;
                    };
                    const trySend = function (withholdPercent: any) {
                        // What an entry gives its address: its balance and its
                        // reward, less what is withheld for the fee. A debt
                        // (below 0) counts whole.
                        const toSendOf = (worker: any) =>
                            Math.round(
                                Math.min(worker.balance, 0) +
                                    (Math.max(worker.balance, 0) +
                                        worker.reward) *
                                        (1 - withholdPercent)
                            );
                        const addressAmounts: any = {};
                        const balanceAmounts: any = {};
                        const shareAmounts: any = {};
                        const timePeriods: any = {};
                        const minerTotals: any = {};
                        let totalSent = 0;
                        let totalShares = 0;

                        // total up miner's balances
                        for (const w in workers) {
                            const worker = workers[w];
                            totalShares += worker.totalShares || 0;
                            worker.balance = worker.balance || 0;
                            worker.reward = worker.reward || 0;
                            // get miner payout totals
                            const toSendSatoshis = toSendOf(worker);
                            const address = addressOf(w);
                            if (!address) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Keeping balance: cannot determine payout address for worker ' +
                                        w
                                );
                                continue;
                            }
                            // An entry below 0 is a debt: a payment that was
                            // booked by hand (docs/guide.md, "When the answer
                            // to a payment is lost"). It counts against the
                            // other entries of the address, here and in the
                            // amount.
                            minerTotals[address] =
                                (minerTotals[address] || 0) + toSendSatoshis;
                        }
                        // now process each workers balance, and pay the miner
                        for (const w in workers) {
                            const worker = workers[w];
                            worker.balance = worker.balance || 0;
                            worker.reward = worker.reward || 0;
                            const address = addressOf(w);
                            if (!address) {
                                // the full reward, on a retry for fees too
                                worker.sent = 0;
                                worker.balanceChange = worker.reward;
                                continue;
                            }
                            const toSendSatoshis = toSendOf(worker);
                            // if miners total is enough, go ahead and add this worker balance
                            if (minerTotals[address] >= minPaymentSatoshis) {
                                totalSent += toSendSatoshis;
                                // send funds
                                worker.sent = satoshisToCoins(toSendSatoshis);
                                worker.balanceChange =
                                    Math.min(worker.balance, toSendSatoshis) *
                                    -1;
                                addressAmounts[address] = coinsRound(
                                    (addressAmounts[address] || 0) + worker.sent
                                );
                            } else {
                                // add to balance, not enough minerals: all of
                                // it, also when less is paid for the fees
                                worker.sent = 0;
                                worker.balanceChange = worker.reward;
                                // track balance changes
                                if (worker.balanceChange > 0) {
                                    if (
                                        balanceAmounts[address] != null &&
                                        balanceAmounts[address] > 0
                                    ) {
                                        balanceAmounts[address] = coinsRound(
                                            balanceAmounts[address] +
                                                satoshisToCoins(
                                                    worker.balanceChange
                                                )
                                        );
                                    } else {
                                        balanceAmounts[address] =
                                            satoshisToCoins(
                                                worker.balanceChange
                                            );
                                    }
                                }
                            }
                            // track share work
                            if (worker.totalShares > 0) {
                                if (
                                    shareAmounts[address] != null &&
                                    shareAmounts[address] > 0
                                ) {
                                    shareAmounts[address] += worker.totalShares;
                                } else {
                                    shareAmounts[address] = worker.totalShares;
                                }
                            }
                        }

                        // if no payouts...continue to next set of callbacks
                        if (Object.keys(addressAmounts).length === 0) {
                            callback(null, booksOf(workers, rounds));
                            return;
                        }

                        // do final rounding of payments per address
                        // this forces amounts to be valid (0.12345678)
                        for (const a in addressAmounts) {
                            addressAmounts[a] = coinsRound(addressAmounts[a]);
                        }

                        const rpccallTracking =
                            'sendmany "" ' + JSON.stringify(addressAmounts);
                        const sending: Sending = {
                            daemon: paymentDaemon,
                            height: daemonHeight,
                            payment: {
                                time: Date.now(),
                                txid: '',
                                shares: totalShares,
                                paid: satoshisToCoins(totalSent),
                                miners: Object.keys(addressAmounts).length,
                                blocks: rounds
                                    .filter(function (r: any) {
                                        return r.category == 'generate';
                                    })
                                    .map(function (r: any) {
                                        return parseInt(r.height);
                                    }),
                                amounts: addressAmounts,
                                balances: balanceAmounts,
                                work: shareAmounts
                            },
                            books: booksOf(workers, rounds)
                        };

                        // nothing was sent
                        const refused = function (error: any) {
                            if (
                                error.code === -6 &&
                                error.message &&
                                error.message.includes('insufficient funds') &&
                                tries < 5 // only try up to XX times (Max, 0.5%)
                            ) {
                                // we thought we had enough funds to send payments, but apparently not...
                                // try decreasing payments by a small percent to cover unexpected tx fees?
                                const higherPercent = withholdPercent + 0.001; // 0.1%
                                logger.warning(
                                    logSystem,
                                    logComponent,
                                    'Insufficient funds (??) for payments (' +
                                        satoshisToCoins(totalSent) +
                                        '), decreasing rewards by ' +
                                        (higherPercent * 100).toFixed(1) +
                                        '% and retrying'
                                );
                                tries++;
                                trySend(higherPercent);
                                return;
                            }
                            logger.warning(
                                logSystem,
                                logComponent,
                                rpccallTracking
                            );
                            logger.error(
                                logSystem,
                                logComponent,
                                'Error sending payments ' +
                                    JSON.stringify(error)
                            );
                            // One name that is no address (-5), or one address
                            // in two spellings (-8), and the daemon refuses the
                            // payments of everyone, run after run.
                            if (!payees && [-5, -8].includes(error.code)) {
                                askPayees(function (answers) {
                                    if (!answers) return callback(true);
                                    payees = answers;
                                    trySend(withholdPercent);
                                });
                                return;
                            }
                            // payment failed, prevent updates to redis
                            callback(true);
                        };

                        // POINT OF NO RETURN! GOOD LUCK!
                        // WE ARE SENDING PAYMENT CMD TO DAEMON
                        const send = function () {
                            daemon.cmd(
                                'sendmany',
                                ['', addressAmounts, minConfPayout],
                                function ({ error, response, data }: any) {
                                    if (
                                        mayBeDone(error) ||
                                        (!error && !response)
                                    ) {
                                        logger.warning(
                                            logSystem,
                                            logComponent,
                                            rpccallTracking
                                        );
                                        logger.error(
                                            logSystem,
                                            logComponent,
                                            'The answer to sendmany is lost (' +
                                                (error?.message ||
                                                    JSON.stringify(
                                                        error ?? data
                                                    )) +
                                                '), and the payments may have been sent. ' +
                                                'The next run looks into the wallet'
                                        );
                                        callback(true);
                                        return;
                                    }
                                    bookOrDrop(error, response).then(function (
                                        paid
                                    ) {
                                        if (paid) callback(null, []);
                                        else refused(error);
                                    }, notPaid);
                                },
                                true,
                                true
                            );
                        };
                        const bookOrDrop = async function (
                            error: any,
                            txid: string | undefined
                        ) {
                            // an old daemon also says no ("Transaction commit
                            // failed") when its wallet has taken the payment
                            if (Number.isInteger(error?.code))
                                txid = await findSent(sending);
                            if (!txid) {
                                await dropSending(redisClient, coin, sending);
                                return false;
                            }
                            // it worked, congrats on your pools payout ;)
                            logger.special(
                                logSystem,
                                logComponent,
                                'Sent ' +
                                    satoshisToCoins(totalSent) +
                                    ' to ' +
                                    Object.keys(addressAmounts).length +
                                    ' miners; txid: ' +
                                    txid
                            );
                            if (withholdPercent > 0) {
                                logger.warning(
                                    logSystem,
                                    logComponent,
                                    'Had to withhold ' +
                                        withholdPercent * 100 +
                                        '% of reward from miners to cover transaction fees. ' +
                                        'Fund pool wallet with coins to prevent this from happening'
                                );
                            }
                            sending.payment.txid = txid;
                            startRedisTimer();
                            await book(sending);
                            endRedisTimer();
                            return true;
                        };
                        const notPaid = function (error: any) {
                            logger.error(
                                logSystem,
                                logComponent,
                                'No payments in this run: ' + error.message
                            );
                            callback(true);
                        };
                        startSending(
                            redisClient,
                            coin,
                            sending,
                            paymentsBefore
                        ).then(send, notPaid);
                    };

                    // Asks the daemon about the addresses of all workers, also of
                    // those below the minimum: together with another spelling
                    // they may reach it, and a debt counts for both. Calls back
                    // with what it calls each of them, or with nothing when that
                    // changes nothing (or it did not say).
                    const askPayees = function (
                        done: (
                            answers: Record<string, string | null> | null
                        ) => void
                    ) {
                        const addresses = [
                            ...new Set(Object.keys(workers).map(payoutAddress))
                        ].filter((address) => address !== null);
                        startRPCTimer();
                        daemon.batchCmd(
                            addresses.map((address) => [
                                'validateaddress',
                                [address]
                            ]),
                            function (error: any, answers: any) {
                                endRPCTimer();
                                const known: Record<string, string | null> = {};
                                const asked =
                                    !error &&
                                    Array.isArray(answers) &&
                                    answers.length === addresses.length &&
                                    answers.every(function (answer, i) {
                                        const result = answer?.result;
                                        if (
                                            answer?.id !== i ||
                                            typeof result?.isvalid !== 'boolean'
                                        )
                                            return false;
                                        known[addresses[i]] = result.isvalid
                                            ? result.address || addresses[i]
                                            : null;
                                        return true;
                                    });
                                done(
                                    asked &&
                                        addresses.some((a) => known[a] !== a)
                                        ? known
                                        : null
                                );
                            }
                        );
                    };

                    // attempt to send any owed payments. A debt has to count
                    // against every spelling of its address, so with one in
                    // the books the daemon is asked before the first try.
                    const inDebt = Object.keys(workers).some(
                        (w) => workers[w].balance < 0 && payoutAddress(w)
                    );
                    if (!inDebt) return trySend(0);
                    askPayees(function (answers) {
                        payees = answers;
                        trySend(0);
                    });
                },

                /*
                Step 5 - Final redis commands
            */
                function (books: any, callback: any) {
                    if (books.length === 0) {
                        callback();
                        return;
                    }

                    startRedisTimer();
                    execCommands(redisClient, books).then(
                        function () {
                            endRedisTimer();
                            callback();
                        },
                        function (error: any) {
                            endRedisTimer();
                            // Redis goes on after a command that it refuses
                            logger.error(
                                logSystem,
                                logComponent,
                                'Could not write the books of this run: ' +
                                    (error.errorIndexes
                                        ? error.errorIndexes
                                              .map(
                                                  (i: number) =>
                                                      books[i].join(' ') +
                                                      ': ' +
                                                      error.replies[i]?.message
                                              )
                                              .join('; ')
                                        : error.message)
                            );
                            callback(true);
                        }
                    );
                }
            ],
            async function (failed: any) {
                const allOut = await sendAgain().catch((error) => {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Could not look for payments that have not gone out: ' +
                            error.message
                    );
                    return false;
                });
                // when a run last came to its end with nothing wrong, for
                // whoever watches the payments (/api/health)
                if (!failed && !shortOfFunds && allOut)
                    redisClient
                        .hSet(coin + ':stats', 'lastPaymentRun', Date.now())
                        .catch(() => {});
                paymentInterval = setTimeout(
                    processPayments,
                    paymentIntervalSecs * 1000
                );

                const paymentProcessTime = Date.now() - startPaymentProcess;
                logger.debug(
                    logSystem,
                    logComponent,
                    'Finished interval - time spent: ' +
                        paymentProcessTime +
                        'ms total, ' +
                        timeSpentRedis +
                        'ms redis, ' +
                        timeSpentRPC +
                        'ms daemon RPC'
                );
            }
        );
    };

    /** The address that a worker's name begins with, or null when it holds
     *  none. 40 hex digits are the hash of a key, paid at its address. */
    function payoutAddress(worker: string): string | null {
        const address = worker.split('.')[0].trim();
        if (address.length !== 40) return address || null;
        return /^[0-9a-f]{40}$/i.test(address)
            ? StratumUtil.addressFromEx(poolOptions.address, address)
            : null;
    }
}
