import fs from 'node:fs';
import path from 'node:path';
import {
    createRedisClient,
    describeRedis,
    execCommands,
    sendRawCommand
} from './redisUtil.ts';
import { extraNonceKey } from './extraNonces.ts';
import type { Logger } from './logUtil.ts';

/*
This module deals with handling shares when in internal payment processing mode. It connects to a redis
database and inserts shares with the database structure of:

key: coin_name + ':' + block_height
value: a hash with..
        key:

 */

/*
 * Shares and blocks are taken only while they can be recorded.
 *
 * On 2026-12-02 two pools pointed at a Redis address that had stopped
 * answering. node-redis kept every write in memory for a reconnect that never
 * came, while the stratum kept taking shares and submitting blocks; the
 * restart that fixed the address dropped four hours of found blocks, and their
 * coins sat in the pool wallet, credited to nobody.
 *
 * - A small write every CHECK_INTERVAL_MS shows whether Redis takes writes.
 *   While none has succeeded for RECORDING_GRACE_MS, isRecording() is false
 *   and the pool worker turns miners away (src/poolWorker.ts). A Redis restart
 *   or a short network blip passes without dropping anyone: the writes made
 *   meanwhile wait in node-redis and go out on reconnect.
 * - A found block is written to a file in unrecorded-blocks/ before it goes to
 *   Redis, and the file is removed once Redis has it. A block found in the
 *   grace window therefore survives a restart. Every pool process retries the
 *   files of its coin while Redis takes writes, and a mark in Redis keeps a
 *   block from being recorded twice.
 */
const RECORDING_GRACE_MS = 30 * 1000;
const CHECK_INTERVAL_MS = 5 * 1000;
// A file younger than this is left to the write that created it (normally a
// matter of milliseconds), so a retry does not race it.
const RETRY_AFTER_MS = 60 * 1000;
// How long Redis remembers a recorded block. It only has to outlast the file,
// which is retried every few seconds while Redis takes writes.
const RECORDED_MARK_TTL_S = 7 * 24 * 60 * 60;
// How long it remembers the solutions of a work after the last one came. A
// server takes solutions of its node's last few works, so on a chain that moves
// this is far longer than one can still come in. Where nothing has moved and no
// one has mined for that long, a miner who comes back must be credited.
const SOLUTIONS_TTL_S = 60 * 60;

/*
 * Counts a share and records a block, each of them once; the two are decided
 * apart. A solution that one server's node refused and another's accepted is
 * one share and a block, in whatever order the two come in.
 *
 * - The share commands (ARGV[1]) belong to the solution ARGV[3] of a work, and
 *   run when the work's set (KEYS[1]) does not hold it yet. An Ethash solution
 *   is good at every process of the pool: nodes that mine to the same address
 *   hand out the same header, so a miner could send one solution to each
 *   server. They do not run either when the extranonce that the nonce begins
 *   with (KEYS[3]) is held by another connection than the one it came in
 *   through (ARGV[6], empty for eth-proxy; see ethashStratum.ts).
 * - The block commands (ARGV[2]) run unless the block has its mark (KEYS[2]).
 *
 * The commands run as in MULTI, where one failing command does not stop the
 * rest, except for a RENAME: it is skipped when its key does not exist
 * (timesCurrent only exists for PPLNT), and when the new name is taken. Two
 * miners can solve one height at nearly the same moment, and only one of the
 * blocks pays: the round that the first one closed stays, and the shares since
 * then count for the next round. The commands are decoded before anything is
 * written. Returns {share, block, errors of failed commands...}: 1 when this
 * run did it, 0 for a repeat or when there was nothing to do, and for the share
 * 2 when its nonce belongs to another connection.
 */
const COUNT_ONCE_SCRIPT = `
local share, block = cjson.decode(ARGV[1]), cjson.decode(ARGV[2])
local result = {0, 0}
local function run(commands)
    for _, command in ipairs(commands) do
        if string.lower(command[1]) ~= 'rename' or (redis.call('EXISTS', command[2]) == 1 and redis.call('EXISTS', command[3]) == 0) then
            local reply = redis.pcall(unpack(command))
            if type(reply) == 'table' and reply.err then
                table.insert(result, command[1] .. ' ' .. command[2] .. ': ' .. reply.err)
            end
        end
    end
end
local owner = redis.call('GET', KEYS[3])
if owner and owner ~= ARGV[6] then
    result[1] = 2
elseif ARGV[3] ~= '' then
    result[1] = redis.call('SADD', KEYS[1], ARGV[3])
    redis.call('EXPIRE', KEYS[1], ARGV[4])
    if result[1] == 1 then run(share) end
end
if #block > 0 and redis.call('EXISTS', KEYS[2]) == 0 then
    result[2] = 1
    run(block)
    redis.call('SET', KEYS[2], '1', 'EX', ARGV[5])
end
return result
`;
const OF_ANOTHER = 'its nonce begins with the extranonce of another connection';

/** Timings and the journal directory, for tests. */
export interface ShareProcessorInternals {
    journalDir?: string;
    graceMs?: number;
    checkIntervalMs?: number;
}

export default function (
    this: any,
    logger: Logger,
    poolConfig: any,
    internals: ShareProcessorInternals = {}
) {
    const redisConfig = poolConfig.redis;
    const coin = poolConfig.coin.name;
    const journalDir =
        internals.journalDir || path.resolve('unrecorded-blocks');
    const graceMs = internals.graceMs ?? RECORDING_GRACE_MS;
    const checkIntervalMs = internals.checkIntervalMs ?? CHECK_INTERVAL_MS;
    // Share-based accrual buffer: pps / dpps / fpps / ppsplus / smpps / esmpps
    // all accrue per-share value (drained by the payment processor on a timer,
    // independent of block finds), so each valid share's difficulty is mirrored
    // into coin:pps:shareBuffer. roundCurrent stays exclusively for block-based
    // round accounting (prop/pplnt/solo/pplns). See docs/payment-schemes.md.
    const paymentMode =
        (poolConfig.paymentProcessing &&
            poolConfig.paymentProcessing.paymentMode) ||
        'prop';
    const ppsEnabled =
        paymentMode === 'pps' ||
        paymentMode === 'dpps' ||
        paymentMode === 'fpps' ||
        paymentMode === 'ppsplus' ||
        paymentMode === 'smpps' ||
        paymentMode === 'esmpps';
    // PPLNS keeps a rolling, capped log of recent shares ("worker:diff", newest
    // first) that spans round boundaries; on a block it is snapshotted into
    // coin:shares:pplnsRound<height>, and the payment processor pays each block
    // from its last-N-shares window (windowDiff = N * networkDiff). Used by pure
    // pplns and by ppsplus (which distributes the tx-fee portion of each block
    // PPLNS-style). Block-based — no float / liability. See
    // docs/payment-schemes.md and src/pplnsLogic.ts.
    const pplnsEnabled = paymentMode === 'pplns' || paymentMode === 'ppsplus';
    // Cap on the rolling log (entries). It must comfortably exceed the share
    // count covered by the window; if it is too small the window simply uses
    // every entry it has (still a valid proportional payout, just a shorter N).
    // Read from whichever mode owns the window (pplns or ppsplus).
    const pplnsWindowConfig =
        (poolConfig.paymentProcessing &&
            (poolConfig.paymentProcessing.pplns ||
                poolConfig.paymentProcessing.ppsplus)) ||
        {};
    const pplnsMaxLog = Math.max(
        parseInt(pplnsWindowConfig.maxLogLength || (100000 as any), 10),
        1
    );

    const forkId = process.env.forkId;
    const logSystem = 'Pool';
    const logComponent = coin;
    const logSubCat = 'Thread ' + (parseInt(forkId as string) + 1);

    const connection = createRedisClient(redisConfig, function (err: any) {
        logger.error(
            logSystem,
            logComponent,
            logSubCat,
            'Redis client had an error: ' + JSON.stringify(err.message)
        );
    });
    // Exposed so a caller can close it (tests, and any future graceful
    // shutdown); the pool worker itself keeps it open for the process lifetime.
    this.connection = connection;

    connection.on('ready', function () {
        logger.debug(
            logSystem,
            logComponent,
            logSubCat,
            'Share processing setup with redis (' +
                describeRedis(redisConfig) +
                ')'
        );
    });
    connection.on('end', function () {
        logger.error(
            logSystem,
            logComponent,
            logSubCat,
            'Connection to redis database has been ended'
        );
    });
    connection
        .info()
        .then(function (response) {
            const parts = response.split('\r\n');
            let version;
            let versionString;
            for (let i = 0; i < parts.length; i++) {
                if (parts[i].indexOf(':') !== -1) {
                    const valParts = parts[i].split(':');
                    if (valParts[0] === 'redis_version') {
                        versionString = valParts[1];
                        version = parseFloat(versionString);
                        break;
                    }
                }
            }
            if (!version) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    'Could not detect redis version - but be super old or broken'
                );
            } else if (version < 2.6) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    "You're using redis version " +
                        versionString +
                        ' the minimum required version is 2.6. Follow the damn usage instructions...'
                );
            }
        })
        .catch(function () {
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                'Redis version check failed'
            );
        });

    // 'starting' until the first write succeeds; miners wait for it too.
    let state: 'starting' | 'recording' | 'down' = 'starting';
    const startedAt = Date.now();
    let lastWriteAt = 0;
    const recordingListeners: Array<(recording: boolean) => void> = [];

    /** True while Redis has taken a write within the grace period. */
    this.isRecording = function () {
        return state === 'recording';
    };
    /** Calls `listener` with the new value whenever isRecording() changes. */
    this.onRecordingChange = function (listener: (recording: boolean) => void) {
        recordingListeners.push(listener);
    };

    function setState(next: typeof state) {
        if (next === state) return;
        const previous = state;
        state = next;
        if (next === 'down') {
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                `Redis (${describeRedis(redisConfig)}) has taken no write for ${graceMs / 1000} s: miners are turned away until it does (their shares and blocks could not be recorded)`
            );
        } else if (previous === 'down') {
            logger.special(
                logSystem,
                logComponent,
                logSubCat,
                'Redis takes writes again: taking miners'
            );
        }
        for (const listener of recordingListeners) {
            listener(next === 'recording');
        }
    }

    function checkRecording() {
        const now = Date.now();
        if (now - (lastWriteAt || startedAt) >= graceMs) setState('down');
        // Only while connected: a write made now would otherwise wait in
        // node-redis's offline queue and prove nothing.
        if (!connection.isReady) return;
        connection
            .set(coin + ':writeCheck', String(now), {
                expiration: { type: 'PX', value: graceMs * 2 }
            })
            .then(function () {
                lastWriteAt = Date.now();
                setState('recording');
                retryJournal();
            })
            .catch(function () {});
    }
    const checkTimer = setInterval(checkRecording, checkIntervalMs);
    checkTimer.unref?.();
    connection.on('ready', checkRecording);

    /*
     * Found blocks: a file first, then Redis (see the top of this file).
     */
    function writeJournal(record: any) {
        fs.mkdirSync(journalDir, { recursive: true });
        const name =
            [coin, record.height, record.blockHash, record.solution?.nonce]
                .filter((part) => part !== undefined)
                .join('-')
                .replace(/[^\w.-]/g, '_') + '.json';
        const file = path.join(journalDir, name);
        // Written whole, then renamed, so a reader never sees half a file.
        fs.writeFileSync(file + '.tmp', JSON.stringify(record) + '\n');
        fs.renameSync(file + '.tmp', file);
        toDisk(file);
        return file;
    }

    /*
     * The file outlives this process as it is; to outlive a power cut it has to
     * reach the disk. Nothing waits for that: a busy disk takes seconds, and the
     * miners of this process would get no answer and no new job meanwhile.
     */
    function toDisk(file: string) {
        function report(err: NodeJS.ErrnoException | null) {
            // ENOENT: Redis has the block by now, and the file is gone
            if (err && err.code !== 'ENOENT')
                logger.warning(
                    logSystem,
                    logComponent,
                    logSubCat,
                    `${file} may not outlive a power cut: ${err.message}`
                );
        }
        fs.open(file, 'r+', function (err, fd) {
            if (err) return report(err);
            fs.fsync(fd, function (err) {
                report(err);
                fs.close(fd, function () {});
            });
        });
    }

    /** As text; half a surrogate pair would not pass the script's decoder. */
    function asText(commands: Array<Array<string | number>>) {
        return commands.map((command) =>
            command.map((value) => Buffer.from(String(value)).toString())
        );
    }

    function countOnce(
        share: Array<Array<string | number>>,
        solution:
            | {
                  work: string;
                  nonce: string;
                  extraNonce?: string;
                  owner?: string;
              }
            | undefined,
        block: Array<Array<string | number>>,
        blockHash: string
    ) {
        return sendRawCommand(connection, [
            'EVAL',
            COUNT_ONCE_SCRIPT,
            '3',
            `${coin}:solutions:${solution ? solution.work : ''}`,
            `${coin}:recordedBlock:${blockHash}`,
            extraNonceKey(coin, solution?.extraNonce ?? ''),
            JSON.stringify(asText(share)),
            JSON.stringify(asText(block)),
            solution ? solution.nonce : '',
            String(SOLUTIONS_TTL_S),
            String(RECORDED_MARK_TTL_S),
            solution?.owner ?? ''
        ]) as Promise<unknown> as Promise<[number, number, ...string[]]>;
    }

    function writeBlock(record: any, file: string | null, isRetry: boolean) {
        return countOnce(
            record.share || [],
            record.solution,
            record.commands,
            record.blockHash
        )
            .then(function ([counted, recorded, ...errors]) {
                if (errors.length) {
                    logger.error(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Recording block ${record.height} had errors: ${errors.join('; ')}`
                    );
                }
                if (counted === 2) {
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `The share of block ${record.height} not counted: ${OF_ANOTHER}`
                    );
                }
                if (isRetry && recorded === 1) {
                    logger.special(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Block ${record.height} recorded from ${file}; it had not reached Redis`
                    );
                }
                if (!isRetry && recorded === 0) {
                    logger.warning(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Block ${record.height} not recorded: the pool has recorded one of the same work before`
                    );
                }
                if (file) fs.rmSync(file, { force: true });
            })
            .catch(function (err: any) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    `Block ${record.height} is not in Redis yet (${(err && err.message) || err})` +
                        (file ? `; it stays in ${file} and is retried` : '')
                );
            });
    }

    /*
     * Without a solution (the shares of a Bitcoin-type pool are tied to their
     * connection) the block share's own commands are part of `block`.
     */
    function recordBlock(
        shareData: any,
        share: Array<Array<string | number>>,
        block: Array<Array<string | number>>
    ) {
        const { height, blockHash, solution } = shareData;
        const commands = (list: Array<Array<string | number>>) =>
            list.map((command) => command.map(String));
        const record = solution
            ? {
                  coin,
                  height,
                  blockHash,
                  solution,
                  share: commands(share),
                  commands: commands(block)
              }
            : {
                  coin,
                  height,
                  blockHash,
                  commands: commands([...share, ...block])
              };
        let file: string | null = null;
        try {
            file = writeJournal(record);
        } catch (err: any) {
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                `Could not write block ${height} to ${journalDir} (${err.message}); it goes to Redis only`
            );
        }
        if (!connection.isReady) {
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                `Block ${height} found while Redis is unreachable; ` +
                    (file
                        ? `it is kept in ${file} until Redis has it`
                        : 'it waits in memory for Redis')
            );
        }
        return writeBlock(record, file, false);
    }

    // Files this process is retrying, so a slow attempt is not doubled.
    const retrying = new Set<string>();
    function retryJournal() {
        let names: string[];
        try {
            names = fs.readdirSync(journalDir);
        } catch {
            return; // no block has been journaled here
        }
        for (const name of names) {
            if (!name.endsWith('.json')) continue;
            const file = path.join(journalDir, name);
            if (retrying.has(file)) continue;
            let record: any;
            try {
                if (Date.now() - fs.statSync(file).mtimeMs < RETRY_AFTER_MS)
                    continue;
                record = JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch (err: any) {
                // Another process has removed it meanwhile, or a power cut came
                // before the disk had all of it: worth a word, once.
                if (err instanceof SyntaxError) {
                    retrying.add(file);
                    logger.error(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `${file} is cut short: see whether Redis has the block that it is named after, then remove it`
                    );
                }
                continue;
            }
            if (record.coin !== coin) continue;
            retrying.add(file);
            writeBlock(record, file, true).finally(function () {
                retrying.delete(file);
            });
        }
    }

    function countSolution(
        shareData: any,
        commands: Array<Array<string | number>>
    ) {
        countOnce(commands, shareData.solution, [], '')
            .then(function ([counted, , ...errors]) {
                if (errors.length) {
                    logger.error(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Counting a share had errors: ${errors.join('; ')}`
                    );
                }
                if (counted !== 1) {
                    logger.warning(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Share by ${shareData.worker} [${shareData.ip}] not counted: ${
                            counted === 2
                                ? OF_ANOTHER
                                : 'the pool has counted the same solution before'
                        }`
                    );
                }
            })
            .catch(function (err: any) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    `Error counting a share: ${(err && err.message) || err}`
                );
            });
    }

    this.handleShare = function (
        isValidShare: boolean,
        isValidBlock: boolean,
        shareData: any
    ) {
        // What counts the share, and what records the block that it is.
        const redisCommands: Array<Array<string | number>> = [];
        const blockCommands: Array<Array<string | number>> = [];

        if (isValidShare) {
            redisCommands.push([
                'hincrbyfloat',
                coin + ':shares:roundCurrent',
                shareData.worker,
                shareData.difficulty
            ]);
            if (ppsEnabled) {
                redisCommands.push([
                    'hincrbyfloat',
                    coin + ':pps:shareBuffer',
                    shareData.worker,
                    shareData.difficulty
                ]);
            }
            if (pplnsEnabled) {
                // newest at the head (matches the newest-first window walk in
                // pplnsLogic.selectPplnsWindow), then trim to the cap
                redisCommands.push([
                    'lpush',
                    coin + ':shares:pplnsWindow',
                    shareData.worker + ':' + shareData.difficulty
                ]);
                redisCommands.push([
                    'ltrim',
                    coin + ':shares:pplnsWindow',
                    0,
                    pplnsMaxLog - 1
                ]);
            }
            redisCommands.push(['hincrby', coin + ':stats', 'validShares', 1]);
        } else {
            redisCommands.push([
                'hincrby',
                coin + ':stats',
                'invalidShares',
                1
            ]);
        }

        /* Stores share diff, worker, and unique value with a score that is the timestamp. Unique value ensures it
           doesn't overwrite an existing entry, and timestamp as score lets us query shares from last X minutes to
           generate hashrate for each worker and pool. */
        const dateNow = Date.now();
        const hashrateData = [
            isValidShare ? shareData.difficulty : -shareData.difficulty,
            shareData.worker,
            dateNow
        ];
        redisCommands.push([
            'zadd',
            coin + ':hashrate',
            (dateNow / 1000) | 0,
            hashrateData.join(':')
        ]);

        if (isValidBlock) {
            // roundCurrent is created by the valid-share hincrbyfloat above (a
            // block share is always a valid share), which runs before this: in
            // the same script, or earlier when another server counted the
            // solution.
            blockCommands.push([
                'rename',
                coin + ':shares:roundCurrent',
                coin + ':shares:round' + shareData.height
            ]);
            // timesCurrent (PPLNT per-worker round time, written by the master
            // process) may not exist -- e.g. a block found before any non-block
            // share recreated it for the round, or a PROP pool. The block
            // script skips a RENAME of a missing key, and one to a height that
            // has its round already.
            blockCommands.push([
                'rename',
                coin + ':shares:timesCurrent',
                coin + ':shares:times' + shareData.height
            ]);
            blockCommands.push([
                'sadd',
                coin + ':blocksPending',
                [
                    shareData.blockHash,
                    shareData.txHash,
                    shareData.height,
                    shareData.worker,
                    dateNow
                ].join(':')
            ]);
            if (pplnsEnabled) {
                // snapshot the rolling window at find time (the block share was
                // just LPUSH'd above, so it is included). The payment processor
                // reads/deletes coin:shares:pplnsRound<height>. COPY needs Redis
                // 6.2+ (already required); REPLACE guards a retried block.
                blockCommands.push([
                    'copy',
                    coin + ':shares:pplnsWindow',
                    coin + ':shares:pplnsRound' + shareData.height,
                    'REPLACE'
                ]);
            }
            blockCommands.push(['hincrby', coin + ':stats', 'validBlocks', 1]);
        } else if (shareData.blockHash) {
            redisCommands.push([
                'hincrby',
                coin + ':stats',
                'invalidBlocks',
                1
            ]);
        }

        const logMultiError = function (err: any) {
            let detail = (err && err.message) || String(err);
            // node-redis throws an aggregate when some MULTI commands fail; name
            // the offending command(s) instead of the opaque "N commands failed".
            if (err && Array.isArray(err.errorIndexes)) {
                detail +=
                    ' [' +
                    err.errorIndexes
                        .map(function (i: number) {
                            const cmd = redisCommands[i]
                                ? redisCommands[i].join(' ')
                                : 'cmd#' + i;
                            const reply = err.replies && err.replies[i];
                            return (
                                cmd +
                                ' -> ' +
                                ((reply && reply.message) || reply)
                            );
                        })
                        .join('; ') +
                    ']';
            }
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                'Error with share processor multi ' + detail
            );
        };

        if (isValidBlock) {
            recordBlock(shareData, redisCommands, blockCommands);
        } else if (isValidShare && shareData.solution) {
            countSolution(shareData, redisCommands);
        } else {
            execCommands(connection, redisCommands).catch(logMultiError);
        }
    };
}
