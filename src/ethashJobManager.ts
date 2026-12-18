import events from 'events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const multiHashing = require('../native/index.cjs');

/*
 * Ethash job manager (Ethereum / Ethereum Classic / VirBiCoin family).
 *
 * Ethash work has nothing in common with the Bitcoin-style pipeline: there is
 * no coinbase to build, no merkle tree and no header for the pool to
 * serialize. The daemon hands out a sealed header hash and the miner returns
 * the nonce and the mix it derived from the DAG:
 *
 *   eth_getWork    -> [headerHash, seedHash, boundary, blockNumber]
 *   eth_submitWork <- [nonce, headerHash, mixHash]
 *
 * So this lives beside jobManager rather than inside it. Every share gets the
 * two checks of the native exports: first keccak alone against the miner's
 * boundary (microseconds, and it turns most bad shares away), then the
 * cache-backed one (about 2 ms), which proves that the mix came from the DAG.
 * That proof is not for block candidates only: one can invent mixes until the
 * keccak clears the boundary, with no Ethash done at all, and such a share
 * must not be credited.
 */

/** Ethash epoch length; Etchash (ECIP-1099) halves the DAG growth by doubling it. */
export const DEFAULT_EPOCH_LENGTH = 30000;
export const ETCHASH_EPOCH_LENGTH = 60000;

const MAX_TARGET = (1n << 256n) - 1n;

export interface EthashWork {
    headerHash: string;
    seedHash: string;
    /** Network boundary as returned by eth_getWork (32-byte hex). */
    boundary: string;
    height: number;
}

const strip = (hex: string) => (hex.startsWith('0x') ? hex.slice(2) : hex);

/** 32-byte buffer from a hex string of any accepted width. */
function hash256(hex: string, name: string): Buffer {
    const clean = strip(hex);
    if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length > 64) {
        throw new Error(`${name} is not a 32-byte hex value`);
    }
    return Buffer.from(clean.padStart(64, '0'), 'hex');
}

/** 8-byte little-endian nonce buffer, as the ethash library expects it. */
function nonceBuffer(nonceHex: string): Buffer {
    const clean = strip(nonceHex);
    if (!/^[0-9a-fA-F]{1,16}$/.test(clean)) {
        throw new Error('nonce is not a hex value of at most 8 bytes');
    }
    // eth_getWork nonces are big-endian hex; the verifier reads a uint64 LE.
    return Buffer.from(clean.padStart(16, '0'), 'hex').reverse();
}

/** Boundary for a share difficulty, the way every ethash pool derives it. */
export function boundaryForDifficulty(difficulty: number): Buffer {
    if (!(difficulty > 0)) throw new Error('difficulty must be positive');
    // Scale so fractional difficulties survive the integer division, and clamp:
    // a difficulty below 1 would otherwise produce a target wider than the
    // 256-bit space, and truncating that to 32 bytes yields a *tighter*
    // boundary — silently rejecting the easy shares it was meant to accept.
    const SCALE = 1000000n;
    const scaled = BigInt(Math.round(difficulty * Number(SCALE)));
    // Below the scale's resolution the boundary is the whole space anyway —
    // and dividing by the rounded-down zero would throw.
    if (scaled <= 0n) return Buffer.alloc(32, 0xff);
    const target = (MAX_TARGET * SCALE) / scaled;
    const clamped = target > MAX_TARGET ? MAX_TARGET : target;
    return Buffer.from(clamped.toString(16).padStart(64, '0'), 'hex');
}

/** The difficulty a boundary expresses: 2^256 over it, to three decimals. */
export function difficultyOfBoundary(boundary: Buffer): number {
    const value = BigInt('0x' + boundary.toString('hex'));
    return value > 0n ? Number((MAX_TARGET * 1000n) / value) / 1000 : Infinity;
}

/** The network difficulty behind a piece of work; 0 without work. */
export function networkDifficultyOf(
    work: { boundary: string } | null | undefined
): number {
    if (!work || !work.boundary) return 0;
    return difficultyOfBoundary(hash256(work.boundary, 'network boundary'));
}

/**
 * The target a miner at `difficulty` hashes against for `work`, and the
 * difficulty a share that clears it is credited at.
 *
 * It is the port boundary, but never tighter than the network's. Miners
 * submit only what clears the target they were given, so a share target
 * harder than the block target makes them drop every block solution that
 * falls between the two — on a small chain that is nearly all of them. The
 * cap costs nothing: a share that clears the network boundary is a block.
 */
export function shareTargetFor(
    difficulty: number,
    work?: { boundary: string } | null
): { boundary: Buffer; difficulty: number } {
    const port = boundaryForDifficulty(difficulty);
    if (!work || !work.boundary) return { boundary: port, difficulty };
    const network = hash256(work.boundary, 'network boundary');
    // Byte order is numeric order for two 32-byte big-endian values.
    if (Buffer.compare(network, port) <= 0) {
        return { boundary: port, difficulty };
    }
    return { boundary: network, difficulty: difficultyOfBoundary(network) };
}

/**
 * Which Ethash exports the loaded native addon is missing. Non-empty means
 * the addon was built from older sources than this code — the operator needs
 * `npm run rebuild:native` (a plain `git pull` does not rebuild it).
 */
export function missingEthashNativeExports(): string[] {
    return ['ethash_verify_final', 'ethash_verify'].filter(
        (name) => typeof (multiHashing as any)[name] !== 'function'
    );
}

export function epochOf(
    height: number,
    epochLength = DEFAULT_EPOCH_LENGTH
): number {
    return Math.floor(height / epochLength);
}

/**
 * The epoch whose seed the DAG at `height` grows from. The seed changes every
 * 30000 blocks on every chain; an Etchash epoch spans two of them and takes
 * the first. The same as epochOf() for Ethash.
 */
export function seedEpochOf(
    height: number,
    epochLength = DEFAULT_EPOCH_LENGTH
): number {
    return epochOf(epochOf(height, epochLength) * epochLength);
}

/**
 * Tracks the daemon's current work and validates submissions against it.
 * Emits 'newWork' when the daemon moves to a new header.
 */
class EthashJobManager extends events.EventEmitter {
    [key: string]: any;

    constructor(options: any = {}) {
        super();
        const _this = this;
        const epochLength = options.epochLength || DEFAULT_EPOCH_LENGTH;
        // geth regenerates the sealing work on every pending-block reassembly
        // (new transactions, recommit ticks), not only on new blocks — several
        // times per block. A share computed on the previous header is still a
        // perfectly good solution for it, and geth's remote sealer keeps recent
        // works and accepts solutions for any of them. Keeping only the newest
        // work here rejected every submission that crossed a rotation — including
        // block solutions, which is fatal for a pool. So recent works stay
        // acceptable, each with its own duplicate ledger.
        const maxWorkWindow = options.maxWorkWindow || 8;
        const works = new Map<
            string,
            EthashWork & { submissions: Set<string> }
        >();

        this.currentWork = null as EthashWork | null;

        /**
         * Feed a raw eth_getWork response; returns true when the work is new.
         * isFirst: it is the first of the daemon that the pool works with from
         * now on; that one may have made a work that is known already.
         */
        this.processWork = function (result: any[], isFirst = false): boolean {
            if (!Array.isArray(result) || result.length < 3) {
                _this.emit(
                    'log',
                    'error',
                    'eth_getWork returned an unusable response'
                );
                return false;
            }
            const [headerHash, seedHash, boundary, blockNumber] = result;
            const height =
                blockNumber === undefined ? 0 : Number(BigInt(blockNumber));

            const known = works.get(headerHash);
            if (known && (!isFirst || known === _this.currentWork))
                return false;

            const work = known || {
                headerHash,
                seedHash,
                boundary,
                height,
                submissions: new Set<string>()
            };
            works.delete(headerHash); // to its end
            works.set(headerHash, work);
            while (works.size > maxWorkWindow) {
                const oldest = works.keys().next().value as string;
                works.delete(oldest);
            }
            _this.currentWork = work;
            _this.emit('newWork', work);
            return true;
        };

        this.epoch = function (): number {
            return _this.currentWork
                ? epochOf(_this.currentWork.height, epochLength)
                : 0;
        };

        /**
         * Validate a miner submission against the target its port was given
         * (capped at the network boundary, see shareTargetFor).
         *
         * Returns { error } on rejection, or { valid: true, isBlockCandidate,
         * difficulty, solution } — the caller submits candidates with
         * eth_submitWork and credits the share at `difficulty`, once for each
         * `solution`.
         */
        this.processShare = function (share: {
            headerHash: string;
            nonce: string;
            mixHash: string;
            difficulty: number;
            worker?: string;
        }) {
            if (!_this.currentWork) return { error: [21, 'no work available'] };
            // Any work still in the window is valid to solve; the daemon is the
            // final judge for candidates on the older ones.
            const work = works.get(share.headerHash);
            if (!work) {
                return { error: [21, 'job not found'] };
            }
            const isStale = work !== _this.currentWork;

            let header: Buffer;
            let mix: Buffer;
            let nonce: Buffer;
            try {
                header = hash256(share.headerHash, 'header hash');
                mix = hash256(share.mixHash, 'mix hash');
                nonce = nonceBuffer(share.nonce);
            } catch (e: any) {
                return { error: [20, e.message] };
            }

            // The values, not the text: a hex number has many spellings. The
            // ledger here is this process's; shareProcessor.ts checks the
            // solution again for the whole pool before it is counted.
            const key = `${nonce.toString('hex')}:${mix.toString('hex')}`;
            if (work.submissions.has(key))
                return { error: [22, 'duplicate share'] };
            work.submissions.add(key);

            const target = shareTargetFor(share.difficulty, work);
            if (
                !multiHashing.ethash_verify_final(
                    header,
                    mix,
                    nonce,
                    target.boundary
                )
            ) {
                return { error: [23, 'low difficulty share'] };
            }
            if (
                !multiHashing.ethash_verify(
                    header,
                    mix,
                    nonce,
                    target.boundary,
                    epochOf(work.height, epochLength),
                    seedEpochOf(work.height, epochLength)
                )
            ) {
                return { error: [23, 'mix hash does not match the DAG'] };
            }

            // The difficulty this share actually achieved (2^256 / final hash):
            // what operators read next to the port difficulty in the share log.
            // Optional on purpose: an addon built before this export exists must
            // degrade the display, not crash the fork on the first share.
            let shareDiff: number | undefined;
            if (typeof multiHashing.ethash_final_hash === 'function') {
                shareDiff = difficultyOfBoundary(
                    multiHashing.ethash_final_hash(header, mix, nonce)
                );
            }

            const networkBoundary = hash256(work.boundary, 'network boundary');
            const isBlockCandidate = multiHashing.ethash_verify_final(
                header,
                mix,
                nonce,
                networkBoundary
            );

            _this.emit('share', {
                worker: share.worker,
                height: work.height,
                headerHash: work.headerHash,
                nonce: share.nonce,
                mixHash: share.mixHash,
                difficulty: target.difficulty,
                shareDiff,
                isStale,
                isBlockCandidate
            });

            return {
                valid: true,
                isBlockCandidate,
                isStale,
                shareDiff,
                work,
                // what the share proves, once for the pool: the mix follows
                // from these two, or the check above had failed
                solution: {
                    work: header.toString('hex'),
                    nonce: nonce.toString('hex')
                },
                difficulty: target.difficulty
            };
        };
    }
}

export default EthashJobManager;
