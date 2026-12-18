import { randomUUID } from 'node:crypto';

import { sendRawCommand, type RedisClient } from './redisUtil.ts';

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

/**
 * To be called before a payment is sent; when it fails, nothing may be sent.
 * `payments` is how many the books had when the balances were read: one more
 * has taken from these since then.
 */
export async function startSending(
    client: RedisClient,
    coin: string,
    sending: Sending,
    payments: number
) {
    sending.id = randomUUID();
    const started = await run(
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
    if (!started)
        throw new Error(
            `another process pays this coin (see ${keyOf(coin)} and ${coin}:payments)`
        );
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
