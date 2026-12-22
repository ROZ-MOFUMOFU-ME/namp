import test from 'node:test';
import assert from 'node:assert/strict';

import { bookSending, startSending } from '../src/paymentSending.ts';

/* What needs Redis is in payment.redis.test.ts and ethashPayment.redis.test.ts. */

test('while Redis does not take the books, the log says why, once for each reason', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const answers: any[] = ['closed', 'closed', 'out of memory', []];
    const client: any = {
        isOpen: true,
        async sendCommand() {
            const answer = answers.shift();
            if (typeof answer === 'string') throw new Error(answer);
            return answer;
        }
    };
    const logs: string[] = [];
    let done = false;
    const booked = bookSending(
        client,
        'coin',
        { id: '1', payment: { time: 1, txid: 'it' }, books: [] },
        (message) => logs.push(message)
    ).then(() => (done = true));
    for (let i = 0; i < 4; i++) {
        assert.equal(done, false);
        await new Promise(setImmediate);
        t.mock.timers.tick(1000);
    }
    await booked;
    assert.deepEqual(
        logs.map((message) => /\((.+)\)/.exec(message)![1]),
        ['closed', 'out of memory']
    );
});

/*
 * A Redis that answers as told: what was asked of it, and whether its note is
 * there. With `sentinel` it looks like the client that follows Sentinel.
 * `looks` is what it says about itself, one for each time it is asked (the
 * last one again after that): which process it is, its role, how much it has
 * written, how much of that a replica has confirmed ('' with none connected).
 */
type Look = {
    server?: string;
    role?: string;
    written?: string;
    confirmed?: string;
    ours?: number;
};
function redisThatSays(
    answers: {
        sentinel?: boolean;
        looks?: Array<Look | Error | unknown[] | null>;
        /** another process has its note there */
        taken?: boolean;
        note?: Error;
        drop?: Error;
    } = {}
) {
    const asked: string[] = [];
    const looks = [...(answers.looks ?? [{ written: '50', confirmed: '50' }])];
    let note: string | undefined = answers.taken ? 'of another' : undefined;
    const answer = async (args: string[]) => {
        const script = args[1];
        if (script.includes("redis.call('SET'")) {
            asked.push('note');
            if (answers.taken) return 0;
            note = 'ours';
            if (answers.note) throw answers.note;
            return 1;
        }
        if (script.includes("redis.call('INFO'")) {
            asked.push('look');
            const look = looks.length > 1 ? looks.shift() : looks[0];
            if (look instanceof Error) throw look;
            if (look === null || Array.isArray(look)) return look;
            const {
                server = 'A',
                role = 'master',
                written = '50',
                confirmed = '',
                ours = note === 'ours' ? 1 : 0
            } = look as Look;
            return [ours, server, role, written, confirmed];
        }
        if (script.includes("redis.call('DEL'")) {
            asked.push('drop');
            if (answers.drop) throw answers.drop;
            if (note === 'ours') note = undefined;
            return null;
        }
        throw new Error('not expected: ' + script);
    };
    const client: any =
        answers.sentinel === false
            ? { isOpen: true, sendCommand: answer }
            : {
                  isOpen: true,
                  getMasterNode: () => undefined,
                  sendCommand: (_readonly: boolean, args: string[]) =>
                      answer(args)
              };
    return { client, asked, note: () => note };
}
const sendingOf = () => ({ payment: { time: 1, txid: '' }, books: [] });
// no patience: what the first look does not show is not waited for
const start = (redis: { client: any }, patience = 0) =>
    startSending(redis.client, 'coin', sendingOf(), 0, patience);
const NOT_SENT = ', and nothing was sent';

test('with Sentinel a payment starts when the Redis that has its note says that a replica has confirmed as much as it had written', async () => {
    const redis = redisThatSays();
    await start(redis);
    assert.deepEqual(redis.asked, ['note', 'look']);
    assert.equal(redis.note(), 'ours');
});

test('it waits for the replica: what was written when the note was first seen is what counts', async () => {
    const redis = redisThatSays({
        looks: [
            { written: '50', confirmed: '49' },
            // more is written meanwhile, which the replica need not have
            { written: '90', confirmed: '49' },
            { written: '95', confirmed: '50' }
        ]
    });
    await start(redis, 5000);
    assert.deepEqual(redis.asked, ['note', 'look', 'look', 'look']);
    assert.equal(redis.note(), 'ours');
});

test('numbers longer than a number holds are compared as they are written', async () => {
    for (const [written, confirmed, starts] of [
        ['99999999999999999999', '100000000000000000000', true],
        ['100000000000000000000', '99999999999999999999', false],
        ['9007199254740993', '9007199254740992', false],
        ['9007199254740992', '9007199254740993', true]
    ] as const) {
        const redis = redisThatSays({ looks: [{ written, confirmed }] });
        assert.equal(
            await start(redis).then(
                () => true,
                () => false
            ),
            starts,
            `${confirmed} of ${written}`
        );
    }
});

test('a replica at 0 has confirmed nothing yet, also when the Redis that has the note has written no more than that', async () => {
    // a Redis that never had a replica is at 0, and so is a replica that has
    // only just come, until it answers for the first time
    for (const [looks, patience] of [
        [[{ written: '0', confirmed: '0' }], 0],
        [
            [
                { written: '0', confirmed: '' },
                { written: '100', confirmed: '0' }
            ],
            300
        ]
    ] as const) {
        const redis = redisThatSays({ looks: [...looks] });
        await assert.rejects(start(redis, patience), {
            message:
                `no standby of Redis confirmed the note of the payment within ${patience / 1000} seconds (is one connected?)` +
                NOT_SENT
        });
        assert.equal(redis.asked.at(-1), 'drop');
        assert.equal(redis.note(), undefined);
    }
    // and it goes on with the first answer of that replica
    const redis = redisThatSays({
        looks: [
            { written: '0', confirmed: '' },
            { written: '14', confirmed: '0' },
            { written: '28', confirmed: '14' }
        ]
    });
    await start(redis, 5000);
    assert.deepEqual(redis.asked, ['note', 'look', 'look', 'look']);
    assert.equal(redis.note(), 'ours');
});

test('without Sentinel nothing is waited for, and it fails as before', async () => {
    const redis = redisThatSays({ sentinel: false });
    await start(redis);
    assert.deepEqual(redis.asked, ['note']);
    assert.equal(redis.note(), 'ours');

    const taken = redisThatSays({ sentinel: false, taken: true });
    await assert.rejects(start(taken), {
        message:
            'another process pays this coin (see coin:paymentSending and coin:payments)'
    });
    assert.deepEqual(taken.asked, ['note']);

    const broken = redisThatSays({
        sentinel: false,
        note: new Error('Socket closed unexpectedly')
    });
    await assert.rejects(start(broken), {
        message: 'Socket closed unexpectedly'
    });
    assert.deepEqual(broken.asked, ['note']);
});

test('nothing is sent, and the note goes, while no replica is connected', async () => {
    const redis = redisThatSays({ looks: [{ confirmed: '' }] });
    await assert.rejects(start(redis), {
        message:
            'no standby of Redis confirmed the note of the payment within 0 seconds (is one connected?)' +
            NOT_SENT
    });
    assert.deepEqual(redis.asked, ['note', 'look', 'drop']);
    assert.equal(redis.note(), undefined);
});

test('nothing is sent when the replica does not confirm it in time', async () => {
    const redis = redisThatSays({
        looks: [{ written: '50', confirmed: '49' }]
    });
    await assert.rejects(start(redis, 300), {
        message:
            'no standby of Redis confirmed the note of the payment within 0.3 seconds (is one connected?)' +
            NOT_SENT
    });
    // it has asked more than once meanwhile
    assert.ok(redis.asked.filter((x) => x === 'look').length > 1);
    assert.equal(redis.asked.at(-1), 'drop');
    assert.equal(redis.note(), undefined);
});

test('nothing is sent when another Redis answers than the one that had the note, also when that one says that its replica has it all', async () => {
    for (const looks of [
        // the standby took over between the two looks: what its own replica
        // has confirmed says nothing about the note
        [
            { server: 'A', written: '50', confirmed: '49' },
            { server: 'B', written: '10', confirmed: '99' }
        ],
        // the master is a replica now
        [{ role: 'slave', written: '50', confirmed: '50' }],
        [
            { server: 'A', written: '50', confirmed: '49' },
            { server: 'A', role: 'slave', written: '50', confirmed: '50' }
        ]
    ]) {
        const redis = redisThatSays({ looks });
        await assert.rejects(start(redis, 5000), {
            message:
                'another Redis answers now than the one that had the note of the payment (a failover?), so nobody knows whether a standby has it' +
                NOT_SENT
        });
        assert.equal(redis.asked.at(-1), 'drop');
    }
});

test('nothing is sent when the Redis that answers does not have the note (its standby took over)', async () => {
    for (const looks of [
        [{ ours: 0, written: '50', confirmed: '50' }],
        [
            { written: '50', confirmed: '49' },
            { ours: 0, server: 'B', written: '50', confirmed: '50' }
        ]
    ]) {
        const redis = redisThatSays({ looks });
        await assert.rejects(start(redis, 5000), {
            message:
                'the note of the payment is gone from Redis (did its standby take over?)' +
                NOT_SENT
        });
        assert.equal(redis.asked.at(-1), 'drop');
    }
});

test('nothing is sent when Redis does not say what its standby has', async () => {
    for (const look of [
        null,
        [],
        [1, '', 'master', '50', '50'],
        [1, 'A', 'master', '', '50'],
        [1, 'A', 'master', '50'],
        [1, 'A', 'master', '5e1', '50'],
        [1, 'A', 'master', '50', '-1']
    ]) {
        const redis = redisThatSays({ looks: [look] });
        await assert.rejects(start(redis), {
            message: 'Redis did not say what its standby has' + NOT_SENT
        });
        assert.deepEqual(redis.asked, ['note', 'look', 'drop']);
        assert.equal(redis.note(), undefined);
    }
    for (const answers of [
        { looks: [new Error('Socket closed unexpectedly')] },
        // it may have written it all the same
        { note: new Error('Socket closed unexpectedly') }
    ]) {
        const redis = redisThatSays(answers);
        await assert.rejects(start(redis), {
            message:
                'Redis did not take the note of the payment, or did not say whether its standby has it (Socket closed unexpectedly)' +
                NOT_SENT
        });
        assert.equal(redis.asked.at(-1), 'drop');
        assert.equal(redis.note(), undefined);
    }
});

test('the note of another process stays: nothing is looked at, and nothing is removed', async () => {
    const redis = redisThatSays({ taken: true });
    await assert.rejects(start(redis), {
        message:
            'another process pays this coin (see coin:paymentSending and coin:payments)' +
            NOT_SENT
    });
    assert.deepEqual(redis.asked, ['note']);
    assert.equal(redis.note(), 'of another');
});

test('a note that cannot be removed is told, with the reason before it', async () => {
    const redis = redisThatSays({
        looks: [{ confirmed: '' }],
        drop: new Error('READONLY')
    });
    await assert.rejects(start(redis), {
        message:
            'no standby of Redis confirmed the note of the payment within 0 seconds (is one connected?)' +
            NOT_SENT +
            '. Its note could not be removed either (READONLY): if it is still there, the next runs wait for it as for a payment whose answer was lost'
    });
    assert.equal(redis.note(), 'ours');
});
