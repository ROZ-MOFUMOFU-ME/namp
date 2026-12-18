import events from 'events';
import crypto from 'crypto';

import * as util from './util.ts';
import blockTemplate from './blockTemplate.ts';

// Import algos and diff1
import algos, {
    diff1,
    getBlockHasher,
    getCoinbaseHasher
} from './algoProperties.ts';

// Unique extranonce per subscriber. Every fork and every server of a pool
// counts on its own, from a random place in the 32 bits: two that hand out the
// same extranonce would both count the same hash. (An instanceId, from 1 to 31
// and another for each, starts a process at its own multiple of 2^27.)
class ExtraNonceCounter {
    [key: string]: any;

    constructor(configInstanceId?: number) {
        let counter = configInstanceId
            ? configInstanceId << 27
            : crypto.randomBytes(4).readUInt32LE(0);

        this.next = function () {
            const extraNonce = util.packUInt32BE(counter++ >>> 0);
            return extraNonce.toString('hex');
        };

        this.size = 4; // bytes
    }
}

// Unique job per new block template
class JobCounter {
    [key: string]: any;

    constructor() {
        let counter = 0;

        this.next = function (this: any) {
            counter++;
            if (counter % 0xffff === 0) counter = 1;
            return this.cur();
        };

        this.cur = function () {
            return counter.toString(16);
        };
    }
}

/**
 * Emits:
 * - newBlock(blockTemplate) - When a new block (previously unknown to the JobManager) is added, use this event to broadcast new jobs
 * - share(shareData, blockHex) - When a worker submits a share. It will have blockHex if a block was found
 **/
class JobManager extends events.EventEmitter {
    [key: string]: any;

    constructor(options: any) {
        super();
        const _this = this;
        const jobCounter = new JobCounter();
        const emitErrorLog = function (text: string) {
            _this.emit('log', 'error', text);
        };

        this.extraNonceCounter = new ExtraNonceCounter(options.instanceId);
        this.extraNoncePlaceholder = Buffer.from('f000000ff111111f', 'hex');
        this.extraNonce2Size =
            this.extraNoncePlaceholder.length - this.extraNonceCounter.size;
        this.currentJob;
        this.validJobs = {};

        const hashDigest = algos[options.coin.algorithm].hash(options.coin);

        // Both hashers are declared per algorithm in algoProperties (blockHasher /
        // coinbaseHasher policies) rather than re-derived from switch statements here.
        const coinbaseHasher = getCoinbaseHasher(options.coin);
        const blockHasher: any = getBlockHasher(options.coin, hashDigest);
        // Stratum V2 standard channels need the coinbase hash to compute each
        // channel's merkle root; expose the policy-selected hasher.
        this.coinbaseHasher = coinbaseHasher;

        const getKotoFoundersReward = function (rpcData: any, recipients: any) {
            if (!options.coin.kotoFoundersReward) {
                return recipients;
            }

            const founders = [];
            for (let i = 0; i < options.coin.kotoFoundersReward.length; i++) {
                const founder = options.coin.kotoFoundersReward[i];
                if (
                    rpcData.height >= founder.start &&
                    rpcData.height <= founder.last
                ) {
                    try {
                        founders.push({
                            percent: 0,
                            value: rpcData.coinbasetxn.foundersreward,
                            script: util.getKotoFounderRewardScript(
                                founder.address
                            )
                        });
                    } catch {
                        emitErrorLog(
                            `Error generating transaction output script for ${founder.address} in rewardRecipients`
                        );
                    }
                }
            }

            return founders.concat(recipients);
        };

        // VIPSTARCOIN / HTMLcoin (qtum-style) block templates MUST carry
        // hashstateroot + hashutxoroot: they are part of the 181-byte header the
        // canonical miner (ccminer -a vipstar / -a html) hashes. If a
        // getblocktemplate response omits them (a daemon hiccup or mid-reorg
        // partial template), blockTemplate.getJobParams() silently falls back to a
        // plain 80-byte job — which the miner cannot reconstruct, so every share it
        // returns is rejected. Refuse such a template instead of broadcasting an
        // unmineable job; the next (complete) poll a few seconds later is served
        // normally. vipstar is the only algorithm in this family (algoProperties),
        // so the algorithm name is a sufficient "requires roots" discriminator.
        const templateHasRequiredRoots = function (rpcData: any) {
            if (options.coin.algorithm !== 'vipstar') return true;
            if (rpcData.hashstateroot && rpcData.hashutxoroot) return true;
            emitErrorLog(
                'Skipping VIPSTARCOIN template at height ' +
                    rpcData.height +
                    ': getblocktemplate is missing hashstateroot/hashutxoroot; ' +
                    'waiting for a complete template before broadcasting'
            );
            return false;
        };

        this.updateCurrentJob = function (rpcData: any) {
            if (!templateHasRequiredRoots(rpcData)) return;
            const tmpBlockTemplate = new (blockTemplate as any)(
                jobCounter.next(),
                rpcData,
                options.poolAddressScript,
                _this.extraNoncePlaceholder,
                options.coin.reward,
                options.coin.txMessages,
                getKotoFoundersReward(rpcData, options.recipients),
                options.network
            );

            _this.currentJob = tmpBlockTemplate;
            _this.emit('updatedBlock', tmpBlockTemplate, true);
            _this.validJobs[tmpBlockTemplate.jobId] = tmpBlockTemplate;
        };

        // returns true if processed a new block
        // isFirst: the first template of the daemon that the pool works with
        // from now on
        this.processTemplate = function (
            this: any,
            rpcData: any,
            isFirst?: boolean
        ) {
            /* Block is new if A) its the first block we have seen so far or B) the blockhash is different and the
           block height is greater than the one we have */
            let isNewBlock = typeof _this.currentJob === 'undefined';
            if (
                !isNewBlock &&
                _this.currentJob.rpcData.previousblockhash !==
                    rpcData.previousblockhash
            ) {
                isNewBlock = true;

                // If new block is outdated/out-of-sync than return. Not if it is
                // the daemon that is another one: what is found on a block that
                // this one does not have is lost, also while it is a little behind
                if (
                    rpcData.height < _this.currentJob.rpcData.height &&
                    !isFirst
                )
                    return false;
            }

            if (!isNewBlock) return false;

            if (!templateHasRequiredRoots(rpcData)) return false;

            const tmpBlockTemplate = new (blockTemplate as any)(
                jobCounter.next(),
                rpcData,
                options.poolAddressScript,
                _this.extraNoncePlaceholder,
                options.coin.reward,
                options.coin.txMessages,
                getKotoFoundersReward(rpcData, options.recipients),
                options.network
            );

            this.currentJob = tmpBlockTemplate;

            this.validJobs = {};
            _this.emit('newBlock', tmpBlockTemplate);

            this.validJobs[tmpBlockTemplate.jobId] = tmpBlockTemplate;

            return true;
        };

        // Build a getwork-style header for the current job using a fixed extraNonce1/2, reusing the
        // exact coinbase->merkleRoot path as processShare so a getwork submit verifies identically.
        this.buildGetworkHeader = function (en1Buffer: any, en2Buffer: any) {
            const job = _this.currentJob;
            if (!job) return null;
            const coinbaseBuffer = job.serializeCoinbase(en1Buffer, en2Buffer);
            const coinbaseHash = coinbaseHasher(coinbaseBuffer);
            const merkleRoot = util
                .reverseBuffer(job.merkleTree.withFirst(coinbaseHash))
                .toString('hex');
            const nTime = util
                .packUInt32BE(job.rpcData.curtime)
                .toString('hex');
            const headerLE = job.serializeHeader(
                merkleRoot,
                nTime,
                '00000000',
                undefined
            );
            return { headerLE, jobId: job.jobId };
        };

        this.processShare = function (
            this: any,
            jobId: any,
            previousDifficulty: any,
            difficulty: any,
            extraNonce1: any,
            extraNonce2: any,
            nTime: any,
            nonce: any,
            ipAddress: any,
            port: any,
            workerName: any,
            versionMask: any,
            isSoloMining: any,
            // Stratum V2 extended channels negotiate their own extranonce
            // size; V1 always uses the pool's.
            extraNonce2Size: number = _this.extraNonce2Size
        ) {
            /*// --- Debug: print submitted values ---
        console.log('[DEBUG][processShare] jobId:', jobId);
        console.log('[DEBUG][processShare] extraNonce1:', extraNonce1);
        console.log('[DEBUG][processShare] extraNonce2:', extraNonce2);
        console.log('[DEBUG][processShare] nTime:', nTime);
        console.log('[DEBUG][processShare] nonce:', nonce);
        console.log('[DEBUG][processShare] versionMask:', versionMask);*/

            const shareError = function (error: any) {
                _this.emit('share', {
                    job: jobId,
                    ip: ipAddress,
                    worker: workerName,
                    difficulty,
                    isSoloMining,
                    error: error[1]
                });
                return { error, result: null };
            };

            const submitTime = (Date.now() / 1000) | 0;

            if (extraNonce2.length / 2 !== extraNonce2Size)
                return shareError([20, 'incorrect size of extranonce2']);

            const job = this.validJobs[jobId];
            if (typeof job === 'undefined' || job.jobId != jobId) {
                return shareError([21, 'job not found']);
            }
            if (nTime.length !== 8) {
                return shareError([20, 'incorrect size of ntime']);
            }
            const nTimeInt = parseInt(nTime, 16);
            if (
                nTimeInt < job.rpcData.curtime ||
                nTimeInt > submitTime + 7200
            ) {
                return shareError([20, 'ntime out of range']);
            }
            if (nonce.length !== 8) {
                return shareError([20, 'incorrect size of nonce']);
            }
            if (!job.registerSubmit(extraNonce1, extraNonce2, nTime, nonce)) {
                return shareError([22, 'duplicate share']);
            }

            const extraNonce1Buffer = Buffer.from(extraNonce1, 'hex');
            const extraNonce2Buffer = Buffer.from(extraNonce2, 'hex');

            const coinbaseBuffer = job.serializeCoinbase(
                extraNonce1Buffer,
                extraNonce2Buffer
            );
            const coinbaseHash = coinbaseHasher(coinbaseBuffer);

            const merkleRoot = util
                .reverseBuffer(job.merkleTree.withFirst(coinbaseHash))
                .toString('hex');

            /*// --- Debug: print header generation parameters ---
        console.log('[DEBUG][processShare] merkleRoot:', merkleRoot);
        console.log('[DEBUG][processShare] nTime:', nTime);
        console.log('[DEBUG][processShare] nonce:', nonce);
        console.log('[DEBUG][processShare] versionMask:', versionMask);*/

            const headerBuffer = job.serializeHeader(
                merkleRoot,
                nTime,
                nonce,
                versionMask
            );
            /*console.log('[DEBUG][processShare] headerBuffer:', headerBuffer.toString('hex'));*/

            // Calculate header hash with nTimeInt parameter for all algorithms including lyra2rev2
            const headerHash = hashDigest(headerBuffer, nTimeInt);

            /*// Debug logging for lyra2rev2
        if (options.coin.algorithm === 'lyra2rev2') {
            console.log(`[DEBUG] lyra2rev2 - headerBuffer: ${headerBuffer.toString('hex')}`);
            console.log(`[DEBUG] lyra2rev2 - nTimeInt: ${nTimeInt}`);
            console.log(`[DEBUG] lyra2rev2 - headerHash: ${headerHash.toString('hex')}`);
            console.log(
                `[DEBUG] lyra2rev2 - reversedHash: ${util.reverseBuffer(headerHash).toString('hex')}`
            );
        }*/

            const headerBigNum = BigInt(
                `0x${util.reverseBuffer(headerHash).toString('hex')}`
            );

            // Initialize algorithm properties
            const algorithm = job.algorithm || options.coin.algorithm;
            const algoProps = algos[algorithm];
            if (!algoProps) {
                return shareError([
                    24,
                    `Algorithm properties not found for ${algorithm}`
                ]);
            }
            // Convert multiplier to BigInt
            const multiplier = BigInt(algoProps.multiplier || 1);
            const SCALE = 100000000n;
            const shareDiffBigInt = (diff1 * multiplier * SCALE) / headerBigNum;
            const shareDiff = Number(shareDiffBigInt) / Number(SCALE);

            /*// Debug output for lyra2rev2
        if (options.coin.algorithm === 'lyra2rev2') {
            console.log(`[DEBUG] lyra2rev2 - headerBigNum: ${headerBigNum}`);
            console.log(`[DEBUG] lyra2rev2 - shareDiff: ${shareDiff}`);
        }*/

            let blockHashInvalid: any;
            let blockHash: any;
            let blockHex: any;

            // Adjusted block difficulty for algorithm multiplier
            const blockDiffAdjusted = job.difficulty * Number(multiplier);

            blockHashInvalid = blockHasher(headerBuffer, nTime).toString('hex');

            // Check if share is a block candidate (matched network difficulty)
            if (job.target >= headerBigNum) {
                blockHex = job
                    .serializeBlock(headerBuffer, coinbaseBuffer)
                    .toString('hex');
                blockHash = blockHasher(headerBuffer, nTime).toString('hex');
            } else {
                if (options.emitInvalidBlockHashes)
                    blockHashInvalid = util
                        .reverseBuffer(util.sha256d(headerBuffer))
                        .toString('hex');

                // Check if share didn't reach the miner's difficulty
                if (shareDiff / difficulty < 0.99) {
                    // Check if share matched a previous difficulty from before a vardiff retarget
                    if (previousDifficulty && shareDiff >= previousDifficulty) {
                        difficulty = previousDifficulty;
                    } else {
                        return shareError([
                            23,
                            `low difficulty share of ${shareDiff}`
                        ]);
                    }
                }
            }

            _this.emit(
                'share',
                {
                    job: jobId,
                    ip: ipAddress,
                    port,
                    worker: workerName,
                    height: job.rpcData.height,
                    blockReward: job.rpcData.coinbasevalue,
                    difficulty,
                    shareDiff: shareDiff.toFixed(8),
                    blockDiff: blockDiffAdjusted,
                    blockDiffActual: job.difficulty,
                    blockHash,
                    blockHashInvalid
                },
                blockHex
            );

            return { result: true, error: null, blockHash };
        };
    }
}

export default JobManager;
