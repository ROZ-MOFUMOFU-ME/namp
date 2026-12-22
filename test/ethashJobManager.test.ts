import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import EthashJobManager, {
    boundaryForDifficulty,
    difficultyOfBoundary,
    networkDifficultyOf,
    shareTargetFor,
    epochOf,
    seedEpochOf,
    DEFAULT_EPOCH_LENGTH,
    ETCHASH_EPOCH_LENGTH
} from '../src/ethashJobManager.ts';
import { extraNonceOf, randomExtraNonce } from '../src/extraNonces.ts';

/*
 * Ethash job handling: work tracking and share validation.
 *
 * Real work captured from a live VirBiCoin daemon (Gvbc 1.9.38, chain 329)
 * so the shapes are the ones a daemon actually sends.
 */

const native = createRequire(import.meta.url)('../native/index.cjs');

const WORK: any[] = [
    '0xded75f7eca9e5f37d930dedace3ca48f0de82d261dfa4cd7e549ecac4efb10d7',
    '0xcc55dae5d4738f1350d80a23aed0b0b0049085afc24eca54277a4ce9600ff670',
    '0x000000004809a7a88ee02c52d11948e7796e29be9718d0fb7c669ec638196b2a',
    '0x2624a9'
];

function makeManager(options: any = {}) {
    const jm: any = new (EthashJobManager as any)(options);
    const events: any = { newWork: [], shares: [], logs: [] };
    jm.on('newWork', (w: any) => events.newWork.push(w));
    jm.on('share', (s: any) => events.shares.push(s));
    jm.on('log', (severity: string, message: string) =>
        events.logs.push({ severity, message })
    );
    return { jm, events };
}

/** What a miner submits for `nonce` (16 hex digits): the mix is the DAG's. */
function mined(nonce: string, work: any[] = WORK) {
    const out = native.ethash_hash(
        Buffer.from(work[0].slice(2), 'hex'),
        Buffer.from(nonce.slice(2), 'hex').reverse(),
        epochOf(Number(work[3]))
    );
    const mixHash = '0x' + out.subarray(32).toString('hex');
    return { headerHash: work[0], nonce, mixHash };
}

test('boundaryForDifficulty scales the 256-bit space', () => {
    // Difficulty 1 is the whole space; doubling it halves the boundary.
    const one = BigInt('0x' + boundaryForDifficulty(1).toString('hex'));
    const two = BigInt('0x' + boundaryForDifficulty(2).toString('hex'));
    assert.equal(boundaryForDifficulty(1).length, 32);
    assert.ok(one > two, 'a harder difficulty must give a lower boundary');
    assert.ok(
        one / two === 2n,
        'the boundary scales inversely with difficulty'
    );

    // Pools hand out fractional difficulties; they must not truncate to zero.
    // Below difficulty 1 the target would exceed the 256-bit space; it must
    // clamp to the maximum instead of wrapping into a tighter boundary.
    const fractional = BigInt(
        '0x' + boundaryForDifficulty(0.5).toString('hex')
    );
    assert.equal(
        fractional,
        one,
        'a sub-1 difficulty clamps to the whole space'
    );
    assert.equal(boundaryForDifficulty(0.5).length, 32);
    assert.throws(() => boundaryForDifficulty(0));
});

test('epoch length follows the chain: Ethash 30000, Etchash 60000', () => {
    assert.equal(epochOf(0), 0);
    assert.equal(epochOf(DEFAULT_EPOCH_LENGTH - 1), 0);
    assert.equal(epochOf(DEFAULT_EPOCH_LENGTH), 1);
    assert.equal(epochOf(2499753), 83);
    // ECIP-1099 halves DAG growth by doubling the epoch length. The DAG's
    // seed still changes every 30000 blocks: an epoch keeps its first.
    assert.equal(epochOf(2499753, ETCHASH_EPOCH_LENGTH), 41);
    assert.equal(seedEpochOf(2499753, ETCHASH_EPOCH_LENGTH), 82);
    assert.equal(seedEpochOf(2499753), 83, 'one and the same for Ethash');
});

test('a share of an Etchash chain is checked against the DAG it was mined on', () => {
    const { jm } = makeManager({ epochLength: ETCHASH_EPOCH_LENGTH });
    jm.processWork([WORK[0], WORK[1], WORK[2], '0x' + (120000).toString(16)]);
    const submit = (epoch: number, seedEpoch: number) => {
        const out = native.ethash_hash(
            Buffer.from(WORK[0].slice(2), 'hex'),
            Buffer.from('0102030405060708', 'hex').reverse(),
            epoch,
            seedEpoch
        );
        return jm.processShare({
            headerHash: WORK[0],
            nonce: '0x0102030405060708',
            mixHash: '0x' + out.subarray(32).toString('hex'),
            difficulty: 1e-9
        });
    };
    assert.deepEqual(submit(2, 2).error, [
        23,
        'mix hash does not match the DAG'
    ]);
    assert.equal(submit(2, 4).valid, true);
});

test('accepts fresh work and ignores a repeat of the same header', () => {
    const { jm, events } = makeManager();

    assert.equal(jm.processWork(WORK), true);
    assert.equal(events.newWork.length, 1);
    assert.equal(jm.currentWork.headerHash, WORK[0]);
    assert.equal(jm.currentWork.seedHash, WORK[1]);
    assert.equal(
        jm.currentWork.height,
        0x2624a9,
        'block number arrives as hex'
    );
    assert.equal(jm.epoch(), 83);

    // The daemon repeats the same work between blocks; that is not a new job.
    assert.equal(jm.processWork(WORK), false);
    assert.equal(events.newWork.length, 1);

    const next = [
        WORK[0].replace('0xde', '0xab'),
        WORK[1],
        WORK[2],
        '0x2624aa'
    ];
    assert.equal(jm.processWork(next), true);
    assert.equal(events.newWork.length, 2);

    // An answer that was overtaken by the next one
    assert.equal(jm.processWork(WORK), false);
    assert.equal(jm.currentWork.headerHash, next[0]);

    // The pool has gone back to a daemon that still has the work of before
    assert.equal(jm.processWork(WORK, true), true);
    assert.equal(jm.currentWork.headerHash, WORK[0]);
    assert.equal(events.newWork.length, 3);
    assert.equal(jm.processWork(WORK, true), false, 'it is that already');
});

test('reports an unusable eth_getWork response instead of throwing', () => {
    const { jm, events } = makeManager();
    assert.equal(jm.processWork(null), false);
    assert.equal(jm.processWork(['only-one-field']), false);
    assert.equal(events.logs.length, 2);
    assert.match(events.logs[0].message, /eth_getWork/);
});

test('rejects submissions that do not belong to the current work', () => {
    const { jm } = makeManager();
    assert.deepEqual(
        jm.processShare({
            headerHash: WORK[0],
            nonce: '0x1',
            mixHash: '0x' + '22'.repeat(32),
            difficulty: 1
        }).error,
        [21, 'no work available']
    );

    jm.processWork(WORK);
    const stale = jm.processShare({
        headerHash: '0x' + 'ff'.repeat(32),
        nonce: '0x1',
        mixHash: '0x' + '22'.repeat(32),
        difficulty: 1
    });
    assert.deepEqual(stale.error, [21, 'job not found']);
});

test('rejects malformed nonces and hashes', () => {
    const { jm } = makeManager();
    jm.processWork(WORK);

    const bad = (share: any) =>
        jm.processShare({ headerHash: WORK[0], ...share }).error;
    assert.equal(
        bad({ nonce: 'zz', mixHash: '0x' + '22'.repeat(32), difficulty: 1 })[0],
        20
    );
    assert.equal(
        bad({
            nonce: '0x1',
            mixHash: '0x' + '22'.repeat(40),
            difficulty: 1
        })[0],
        20
    );
    assert.equal(
        bad({
            nonce: '0x' + '11'.repeat(9),
            mixHash: '0x' + '22'.repeat(32),
            difficulty: 1
        })[0],
        20
    );
});

test('rejects a share that misses the miner difficulty', () => {
    const { jm } = makeManager();
    jm.processWork(WORK);

    // An arbitrary mix at mainnet-scale difficulty: the keccak-only check
    // decides this, and it will not pass.
    const result = jm.processShare({
        headerHash: WORK[0],
        nonce: '0x0102030405060708',
        mixHash: '0x' + '22'.repeat(32),
        difficulty: 1e9
    });
    assert.deepEqual(result.error, [23, 'low difficulty share']);
});

test('accepts a share that clears the miner difficulty and reports it', () => {
    const { jm, events } = makeManager();
    jm.processWork(WORK);

    // Difficulty low enough that any hash clears it: this exercises the
    // accept path and the emitted share, not proof-of-work luck.
    const result = jm.processShare({
        ...mined('0x0102030405060708'),
        difficulty: 1e-9,
        worker: '0xminer.rig1'
    });

    assert.equal(result.error, undefined);
    assert.equal(result.valid, true);
    assert.equal(
        result.isBlockCandidate,
        false,
        'the network boundary is far away'
    );
    assert.equal(events.shares.length, 1);
    assert.equal(events.shares[0].worker, '0xminer.rig1');
    assert.equal(events.shares[0].height, 0x2624a9);
    assert.equal(events.shares[0].headerHash, WORK[0]);
});

test('rejects the same solution submitted twice', () => {
    const { jm } = makeManager();
    jm.processWork(WORK);
    const share = { ...mined('0x0102030405060708'), difficulty: 1e-9 };

    assert.equal(jm.processShare(share).valid, true);
    assert.deepEqual(jm.processShare(share).error, [22, 'duplicate share']);

    // New work clears the ledger: the same nonce is legitimate against it.
    const next = [
        WORK[0].replace('0xde', '0xab'),
        WORK[1],
        WORK[2],
        '0x2624aa'
    ];
    jm.processWork(next);
    assert.equal(
        jm.processShare({
            ...mined('0x0102030405060708', next),
            difficulty: 1e-9
        }).valid,
        true
    );
});

test('rejects the same solution in another spelling', () => {
    const { jm, events } = makeManager();
    jm.processWork(WORK);
    const submit = (nonce: string, mixHash: string) =>
        jm.processShare({
            headerHash: WORK[0],
            nonce,
            mixHash,
            difficulty: 1e-9
        });

    // A nonce whose mix starts with a zero byte, which can be left out too.
    const mix = mined('0x00000000000002c3').mixHash.slice(2);
    assert.ok(mix.startsWith('00'));
    const first = submit('0x00000000000002c3', '0x' + mix);
    assert.equal(first.valid, true);
    for (const [nonce, mixHash] of [
        ['0x00000000000002C3', '0x' + mix],
        ['00000000000002c3', mix],
        ['0x2c3', '0x' + mix],
        ['0x02c3', '0x' + mix],
        ['0x00000000000002c3', '0x' + mix.toUpperCase()],
        ['0x00000000000002c3', '0x' + mix.slice(2)]
    ])
        assert.deepEqual(
            submit(nonce, mixHash).error,
            [22, 'duplicate share'],
            `${nonce} ${mixHash}`
        );
    assert.equal(events.shares.length, 1);

    // Another server of the pool names it the same, however it is spelled
    // there; another nonce is another solution.
    const other = makeManager().jm;
    other.processWork(WORK);
    const there = other.processShare({
        headerHash: WORK[0],
        nonce: '0x2C3',
        mixHash: mix.toUpperCase(),
        difficulty: 1e-9
    });
    assert.deepEqual(there.solution, {
        work: WORK[0].slice(2),
        nonce: 'c302000000000000', // its bytes as they are hashed
        extraNonce: '000000', // no connection may have this one
        owner: ''
    });
    assert.deepEqual(there.solution, first.solution);
    const second = submit(
        '0x00000000000002c4',
        mined('0x00000000000002c4').mixHash
    );
    assert.equal(second.valid, true);
    assert.notDeepEqual(second.solution, first.solution);
});

test('the extranonce of a nonce can be told from the nonce', () => {
    for (const agent of ['NiceHash/1.0.0', 'nicehash/2', 'lolMiner', '']) {
        for (let i = 0; i < 200; i++) {
            const extraNonce = randomExtraNonce(agent);
            assert.equal(extraNonce.length, /^nice/i.test(agent) ? 4 : 6);
            for (const digit of ['0', 'f'])
                assert.equal(
                    extraNonceOf(extraNonce.padEnd(16, digit)),
                    extraNonce
                );
        }
    }
});

test('computes the mix of a share that comes without one', () => {
    // As EthereumStratum has it: the miner sends its part of the nonce only.
    const { jm, events } = makeManager();
    jm.processWork(WORK);
    const { mixHash, ...share } = mined('0x0102030405060708');
    const submit = (difficulty: number, more: any = {}) =>
        jm.processShare({
            ...share,
            extraNonceOwner: 'me',
            difficulty,
            ...more
        });

    assert.deepEqual(submit(1e12).error, [23, 'low difficulty share']);
    assert.deepEqual(submit(1e-9).error, [22, 'duplicate share']);

    const other = mined('0x0102030405060709');
    const result = submit(1e-9, { nonce: other.nonce });
    assert.equal(result.valid, true);
    assert.equal(result.mixHash, other.mixHash, 'what the daemon wants');
    assert.equal(events.shares[0].mixHash, other.mixHash);
    // The nonce belongs to the connection it came in through.
    assert.deepEqual(result.solution, {
        work: WORK[0].slice(2),
        nonce: '0907060504030201',
        extraNonce: '010203',
        owner: 'me'
    });
});

test('an invented mix is neither a share nor a block', () => {
    // At this difficulty any hash clears the boundary, so the keccak-only
    // check lets an invented mix through: whoever sends it has done no Ethash.
    // It must fail as an ordinary share, not only as a block candidate, which
    // the all-ff network boundary makes of every share.
    for (const boundary of [WORK[2], '0x' + 'ff'.repeat(32)]) {
        const { jm, events } = makeManager();
        jm.processWork([WORK[0], WORK[1], boundary, WORK[3]]);
        const real = mined('0x0102030405060708');
        for (const mixHash of [
            '0x' + '22'.repeat(32),
            real.mixHash.replace(/.$/, (c) => (c === '0' ? '1' : '0'))
        ])
            assert.deepEqual(
                jm.processShare({ ...real, mixHash, difficulty: 1e-9 }).error,
                [23, 'mix hash does not match the DAG']
            );
        assert.equal(events.shares.length, 0);

        // The nonce is not used up by that: its real mix still counts.
        const result = jm.processShare({ ...real, difficulty: 1e-9 });
        assert.equal(result.valid, true);
        assert.equal(result.isBlockCandidate, boundary !== WORK[2]);
    }
});

test('a share for the previous work survives a rotation (stale window)', () => {
    // geth rotates the header several times per block (recommit, new txs); a
    // share computed on the previous header must stay acceptable or every
    // rotation throws away in-flight work — including block solutions.
    const { jm, events } = makeManager();
    jm.processWork(WORK);
    const rotated = [
        WORK[0].replace('0xde', '0xab'),
        WORK[1],
        WORK[2],
        WORK[3] // same height: a recommit, not a new block
    ];
    jm.processWork(rotated);

    const result = jm.processShare({
        ...mined('0x0102030405060708'), // the previous header
        difficulty: 1e-9
    });
    assert.equal(result.valid, true);
    assert.equal(result.isStale, true, 'flagged, not rejected');
    assert.equal(result.work.headerHash, WORK[0], 'resolved to its own work');
    assert.equal(events.shares.at(-1).isStale, true);

    // The freshest work is not stale.
    const fresh = jm.processShare({
        ...mined('0x0102030405060708', rotated),
        difficulty: 1e-9
    });
    assert.equal(fresh.isStale, false);
});

test('duplicates are tracked per work across rotations', () => {
    const { jm } = makeManager();
    jm.processWork(WORK);
    const share = { ...mined('0x0102030405060708'), difficulty: 1e-9 };
    assert.equal(jm.processShare(share).valid, true);

    // A rotation must not reset the previous work's duplicate ledger.
    jm.processWork([
        WORK[0].replace('0xde', '0xab'),
        WORK[1],
        WORK[2],
        WORK[3]
    ]);
    assert.deepEqual(jm.processShare(share).error, [22, 'duplicate share']);
});

test('work evicted from the window is genuinely stale', () => {
    const { jm } = makeManager({ maxWorkWindow: 2 });
    jm.processWork(WORK);
    jm.processWork([
        WORK[0].replace('0xde', '0xab'),
        WORK[1],
        WORK[2],
        WORK[3]
    ]);
    jm.processWork([
        WORK[0].replace('0xde', '0xac'),
        WORK[1],
        WORK[2],
        WORK[3]
    ]);

    const result = jm.processShare({
        headerHash: WORK[0], // fell out of the 2-entry window
        nonce: '0x0102030405060708',
        mixHash: '0x' + '22'.repeat(32),
        difficulty: 1e-9
    });
    assert.deepEqual(result.error, [21, 'job not found']);
});

test('a stale addon degrades the achieved-difficulty display, not the share', () => {
    // Operators pull new JS without rebuilding the .node binary; the display
    // helper may be missing. The share must still validate — this crashed the
    // whole fork in production.
    const original = native.ethash_final_hash;
    delete native.ethash_final_hash;
    try {
        const { jm } = makeManager();
        jm.processWork(WORK);
        const result = jm.processShare({
            ...mined('0x0102030405060708'),
            difficulty: 1e-9
        });
        assert.equal(result.valid, true);
        assert.equal(result.shareDiff, undefined);
    } finally {
        native.ethash_final_hash = original;
    }
});

test('the share target is never tighter than the network boundary', () => {
    // WORK's boundary is the network's: ~1.5e10 on this chain.
    const network = networkDifficultyOf({ boundary: WORK[2] });
    assert.ok(network > 1e10 && network < 2e10, `network diff ${network}`);

    // Below the network difficulty the port boundary stands.
    const low = shareTargetFor(1e9, { boundary: WORK[2] });
    assert.equal(low.difficulty, 1e9);
    assert.ok(low.boundary.equals(boundaryForDifficulty(1e9)));

    // Above it the miner gets the network boundary itself and is credited
    // at the network difficulty: every share there is a block.
    const high = shareTargetFor(1e12, { boundary: WORK[2] });
    assert.equal('0x' + high.boundary.toString('hex'), WORK[2]);
    assert.equal(high.difficulty, network);

    // Without work there is nothing to cap against.
    assert.equal(shareTargetFor(1e12, null).difficulty, 1e12);
    assert.equal(networkDifficultyOf(null), 0);
});

test('a port above the network difficulty is capped when shares are checked', () => {
    // A loose network boundary that every hash clears, and a port diff an
    // invented mix cannot meet: capped to the network, the share is a
    // candidate and fails the DAG check — not the cheap one.
    const { jm } = makeManager();
    jm.processWork([WORK[0], WORK[1], '0x' + 'ff'.repeat(32), '0x1']);
    const result = jm.processShare({
        headerHash: WORK[0],
        nonce: '0x0102030405060708',
        mixHash: '0x' + '22'.repeat(32),
        difficulty: 1e9
    });
    assert.deepEqual(result.error, [23, 'mix hash does not match the DAG']);
});

test('a capped share is accepted and credited at the network difficulty', () => {
    // Mined for real at epoch 0 so the DAG check passes. The port asks for
    // 1e15 while the network boundary is the share's own final hash: without
    // the cap this block solution would bounce as "low difficulty share".
    const header = Buffer.alloc(32, 0x11);
    const nonce = Buffer.alloc(8, 0x33);
    const out = native.ethash_hash(header, nonce, 0);
    const finalHash: Buffer = out.subarray(0, 32);
    const headerHex = '0x' + header.toString('hex');

    const { jm, events } = makeManager();
    jm.processWork([
        headerHex,
        WORK[1],
        '0x' + finalHash.toString('hex'),
        '0x1'
    ]);
    const result = jm.processShare({
        headerHash: headerHex,
        nonce: '0x' + Buffer.from(nonce).reverse().toString('hex'),
        mixHash: '0x' + out.subarray(32).toString('hex'),
        difficulty: 1e15
    });

    assert.equal(result.error, undefined);
    assert.equal(result.isBlockCandidate, true);
    const credited = difficultyOfBoundary(finalHash);
    assert.equal(result.difficulty, credited, 'credited at the network diff');
    assert.equal(events.shares.at(-1).difficulty, credited);
    assert.equal(result.shareDiff, credited, 'the hash sits on the boundary');
});
