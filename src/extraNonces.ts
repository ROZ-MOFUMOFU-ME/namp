import crypto from 'crypto';

import { sendRawCommand } from './redisUtil.ts';
import type { RedisClient } from './redisUtil.ts';

/*
 * The extranonces of an Ethash pool: what all nonces of an EthereumStratum
 * connection begin with (src/ethashStratum.ts).
 *
 * Every process and every server of a pool gives out the same work, so no two
 * of their connections may have the same one. Each is held in Redis, as
 * <coin>:extraNonce:<extranonce>, while its connection is open and for up to
 * HELD_S after that: by then the work that it was used on is long gone.
 *
 * They are three bytes long, the most that miners take, so that a miner that
 * speaks eth-proxy and chooses its nonces itself hardly ever comes upon one:
 * a solution counts only when the extranonce that it begins with is nobody's
 * or its connection's own (shareProcessor.ts). NiceHash takes two at the
 * most, for it gives each of its own miners a part of the rest. The first
 * digit tells the two apart, so none is the beginning of another.
 */
const HELD_S = 10 * 60;

const forNiceHash = (hex: string) => hex.startsWith('f');

/** The part of a nonce (16 hex digits) that would be its extranonce. */
export function extraNonceOf(nonce: string) {
    return nonce.slice(0, forNiceHash(nonce) ? 4 : 6);
}

/** Any extranonce, for the miner that calls itself `agent`. */
export function randomExtraNonce(agent: string) {
    const first = /^nicehash\//i.test(agent) ? 15 : crypto.randomInt(15);
    const rest = crypto.randomBytes(8).toString('hex').slice(1);
    return extraNonceOf(first.toString(16) + rest);
}

export const extraNonceKey = (coin: string, extraNonce: string) =>
    `${coin}:extraNonce:${extraNonce}`;

/** 1 when KEYS[1] is ARGV[1]'s for another ARGV[2] seconds, 0 if another's. */
const HOLD_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

/** What gives a connection of the pool an extranonce that no other one has. */
export function createExtraNonces(client: RedisClient, coin: string) {
    return async function (agent: string) {
        const owner: string = crypto.randomUUID();
        const hold = async (extraNonce: string) =>
            Number(
                await sendRawCommand(client, [
                    'EVAL',
                    HOLD_SCRIPT,
                    '1',
                    extraNonceKey(coin, extraNonce),
                    owner,
                    String(HELD_S)
                ])
            ) === 1;
        for (let tries = 0; tries < 100; tries++) {
            const extraNonce = randomExtraNonce(agent);
            if (await hold(extraNonce))
                return {
                    extraNonce,
                    /** What Redis has for it. */
                    owner,
                    /**
                     * To be called while the connection is open. False when
                     * Redis has lost it (a failover) and given it to another.
                     */
                    keep: () => hold(extraNonce)
                };
        }
        throw new Error('all extranonces are in use');
    };
}

export type TakeExtraNonce = ReturnType<typeof createExtraNonces>;
