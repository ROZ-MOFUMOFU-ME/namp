import test from 'node:test';
import assert from 'node:assert/strict';

import { bookSending } from '../src/paymentSending.ts';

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
