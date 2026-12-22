import { randomUUID } from 'node:crypto';

import {
    isSentinelClient,
    sendRawCommand,
    type RedisClient
} from './redisUtil.ts';

/*
 * The payment that is on its way, under <coin>:paymentSending: written just
 * before the daemon is asked to pay, with all that the books get for it, and
 * gone once they have it. As long as it is there nothing else is paid, and the
 * payment process first finds out what became of it. So no payment is made
 * twice or missing in the books, also when the daemon's answer is lost, Redis
 * fails, or the process ends in the middle.
 */
export interface Sending {
    /** Its record for <coin>:payments. */
    payment: { time: number; txid: string; [field: string]: any };
    /** The other Redis commands that go with it. */
    books: Array<Array<string | number>>;
    /** What it takes to find it again. */
    [field: string]: any;
}

const keyOf = (coin: string) => coin + ':paymentSending';

/** The payment that is on its way, if there is one. */
export async function readSending(
    client: RedisClient,
    coin: string
): Promise<Sending | null> {
    return JSON.parse((await client.get(keyOf(coin))) || 'null');
}

/*
 * Each payment has an id of its own. So it does no harm to ask Redis again when
 * an answer was lost (which the client for Sentinel does on its own), and two
 * processes that pay the same coin do not take each other's payment for theirs.
 */
function run(
    client: RedisClient,
    coin: string,
    { id }: Sending,
    script: string,
    ...args: Array<string | number>
): Promise<any> {
    return sendRawCommand(client, [
        'EVAL',
        `local there = redis.call('GET', KEYS[1])
        local ours = there and string.find(there, ARGV[1], 1, true)
        ${script}`,
        '2',
        keyOf(coin),
        coin + ':payments',
        id,
        ...args.map(String)
    ]);
}

const textOf = (error: any) => String(error?.message ?? error);

/** How long a payment waits for the standby of Redis to confirm its note. */
const STANDBY_MS = 5000;
const STANDBY_EVERY_MS = 200;

/*
 * What one Redis says in one answer: whether it has this payment's note, which
 * process it is, whether it is the master, how much it has written, and how
 * much of that a replica has confirmed ('' while none is connected). The
 * numbers stay texts: they count bytes, and may be longer than a number holds.
 */
const LOOK = `
    local server, replication = redis.call('INFO', 'server'), redis.call('INFO', 'replication')
    local confirmed = ''
    for state, offset in string.gmatch(replication, 'slave%d+:ip=[^,]*,port=%d+,state=(%a+),offset=(%d+)') do
        if state == 'online' and (#offset > #confirmed or #offset == #confirmed and offset > confirmed) then
            confirmed = offset
        end
    end
    return {
        ours and 1 or 0,
        string.match(server, 'run_id:(%w+)') or '',
        string.match(replication, 'role:(%a+)') or '',
        string.match(replication, 'master_repl_offset:(%d+)') or '',
        confirmed
    }`;

/** a >= b, for whole numbers written as texts */
const atLeast = (a: string, b: string) =>
    a.length > b.length || (a.length === b.length && a >= b);

/**
 * Why nobody knows that a standby of Redis has the note of this payment, or ''
 * when one has it.
 *
 * Every answer says by itself which Redis gave it, so it does not matter over
 * which connection it came, or whether the client had to ask twice: the Redis
 * that shows the note says how much it has written by then, and the standby
 * has the note when the same Redis, still the master and still with the note,
 * says that a replica has confirmed that much.
 */
async function standbyHasNot(
    client: RedisClient,
    coin: string,
    sending: Sending,
    patience: number
) {
    const until = Date.now() + patience;
    let server = '';
    let written = '';
    for (;;) {
        const answer = await run(client, coin, sending, LOOK);
        const [ours, now, role, offset, confirmed] = Array.isArray(answer)
            ? answer.map(String)
            : [];
        if (
            !/^\w+$/.test(now ?? '') ||
            !/^\d+$/.test(offset ?? '') ||
            !/^\d*$/.test(confirmed ?? 'x')
        )
            return 'Redis did not say what its standby has';
        if (ours !== '1')
            return 'the note of the payment is gone from Redis (did its standby take over?)';
        if (role !== 'master' || (server && now !== server))
            return 'another Redis answers now than the one that had the note of the payment (a failover?), so nobody knows whether a standby has it';
        if (!server) [server, written] = [now, offset];
        // not at 0: there is a replica that has confirmed nothing yet, and a
        // Redis that never had a replica has written as much as that
        if (confirmed && confirmed !== '0' && atLeast(confirmed, written))
            return '';
        if (Date.now() >= until)
            return `no standby of Redis confirmed the note of the payment within ${patience / 1000} seconds (is one connected?)`;
        await new Promise((resolve) => setTimeout(resolve, STANDBY_EVERY_MS));
    }
}

/**
 * To be called before a payment is sent; when it fails, nothing may be sent.
 * `payments` is how many the books had when the balances were read: one more
 * has taken from these since then.
 *
 * With Sentinel a standby takes the master's place by itself, and Redis tells
 * its standby only a moment later what it wrote: a note that is on the master
 * alone is gone with it, and a payment whose answer is lost as well would be
 * made again. So there a payment starts only when a standby has confirmed the
 * note (see standbyHasNot; while none is connected, nothing is paid).
 * Without Sentinel nobody takes the master's place by itself, and a payment
 * starts as soon as the note is written.
 */
export async function startSending(
    client: RedisClient,
    coin: string,
    sending: Sending,
    payments: number,
    patience = STANDBY_MS
) {
    sending.id = randomUUID();
    const start = () =>
        run(
            client,
            coin,
            sending,
            `if there or redis.call('ZCARD', KEYS[2]) ~= tonumber(ARGV[3]) then
                return ours and 1 or 0
            end
            redis.call('SET', KEYS[1], ARGV[2])
            return 1`,
            JSON.stringify(sending),
            payments
        );
    const taken = `another process pays this coin (see ${keyOf(coin)} and ${coin}:payments)`;
    if (!isSentinelClient(client)) {
        if (!(await start())) throw new Error(taken);
        return;
    }
    let missing: string;
    // from the moment Redis is asked to write it; not when it said no
    let mayBeThere = false;
    try {
        mayBeThere = true;
        if (await start())
            missing = await standbyHasNot(client, coin, sending, patience);
        else [mayBeThere, missing] = [false, taken];
        if (!missing) return;
    } catch (error: any) {
        missing = `Redis did not take the note of the payment, or did not say whether its standby has it (${textOf(error)})`;
    }
    // only its own: a note that stays is waited for like a payment whose answer was lost
    let left = '';
    if (mayBeThere)
        await dropSending(client, coin, sending).catch((error: any) => {
            left = `. Its note could not be removed either (${textOf(error)}): if it is still there, the next runs wait for it as for a payment whose answer was lost`;
        });
    throw new Error(missing + ', and nothing was sent' + left);
}

/** It was not sent. */
export async function dropSending(
    client: RedisClient,
    coin: string,
    sending: Sending
) {
    await run(
        client,
        coin,
        sending,
        `if ours then redis.call('DEL', KEYS[1]) end`
    );
}

/*
 * The record goes into <coin>:payments once, and the other commands run only
 * with it. As in MULTI, a command that Redis refuses does not stop the others;
 * the script returns these.
 */
const BOOK_ONCE = `
local refused = {}
if redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3]) == 1 then
    for _, command in ipairs(cjson.decode(ARGV[4])) do
        local reply = redis.pcall(unpack(command))
        if type(reply) == 'table' and reply.err then
            table.insert(refused, table.concat(command, ' ') .. ': ' .. reply.err)
        end
    end
end
if ours then redis.call('DEL', KEYS[1]) end
return refused
`;

/** It was sent: writes it to the books, however long Redis is away. */
export async function bookSending(
    client: RedisClient,
    coin: string,
    sending: Sending,
    logError: (message: string) => void
) {
    const { payment, books } = sending;
    let last: string | undefined;
    for (;;) {
        try {
            const refused = await run(
                client,
                coin,
                sending,
                BOOK_ONCE,
                payment.time,
                JSON.stringify(payment),
                JSON.stringify(books.map((command) => command.map(String)))
            );
            for (const command of refused)
                logError(
                    `The payment ${payment.txid} is in the books, but Redis refused ${command}`
                );
            return;
        } catch (error: any) {
            if (!client.isOpen) throw error;
            if (error.message !== last)
                logError(
                    `The payment ${payment.txid} was sent, but Redis did not take the books ` +
                        `(${error.message}): asking again every second`
                );
            last = error.message;
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
}
