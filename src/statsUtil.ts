/**
 * Pure helpers extracted from libs/stats.js.
 *
 * stats.js imports stratum-pool (algoProperties), whose module graph keeps the
 * event loop alive and makes `node --test` hang. Mirroring the
 * priceProviders / profitSwitchLogic / metrics / health split, the pure
 * formatting, sorting and rounding helpers live here so they can be unit-tested
 * in isolation. Behaviour is preserved verbatim from the original stats.js.
 */

/**
 * Sort an object's own enumerable properties into an array of [key, value] pairs.
 * @param obj object whose own properties are sorted.
 * @param sortedBy property of each value to sort by (default 1).
 * @param isNumericSort numeric compare when true, otherwise case-insensitive string compare.
 * @param reverse reverse the sort order.
 * @returns [[key, value], ...] in sorted order.
 */
export function sortProperties(
    obj: Record<string, any>,
    sortedBy?: string | number,
    isNumericSort?: boolean,
    reverse?: boolean
): [string, any][] {
    sortedBy = sortedBy || 1; // by default first key
    isNumericSort = isNumericSort || false; // by default text sort
    reverse = reverse || false; // by default no reverse

    const reversed = reverse ? -1 : 1;

    const sortable: [string, any][] = [];
    for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            sortable.push([key, obj[key]]);
        }
    }
    if (isNumericSort) {
        sortable.sort(function (a, b) {
            return reversed * (a[1][sortedBy] - b[1][sortedBy]);
        });
    } else {
        sortable.sort(function (a, b) {
            const x = a[1][sortedBy].toLowerCase();
            const y = b[1][sortedBy].toLowerCase();
            return x < y ? reversed * -1 : x > y ? reversed : 0;
        });
    }
    return sortable; // array in format [ [ key1, val1 ], [ key2, val2 ], ... ]
}

/**
 * Sort an object's properties and rebuild it as a new object in sorted order.
 */
export function sortObjectByProperty(
    objects: Record<string, any>,
    sortedBy?: string | number,
    isNumericSort?: boolean,
    reverse?: boolean
): Record<string, any> {
    const newObject: Record<string, any> = {};
    const sortedArray = sortProperties(
        objects,
        sortedBy,
        isNumericSort,
        reverse
    );
    for (let i = 0; i < sortedArray.length; i++) {
        newObject[sortedArray[i][0]] = sortedArray[i][1];
    }
    return newObject;
}

/** Round a number to the given number of decimal digits. */
export function roundTo(n: number, digits?: number): number {
    if (digits === undefined) {
        digits = 0;
    }
    const multiplicator = Math.pow(10, digits);
    n = parseFloat((n * multiplicator).toFixed(11));
    const test = Math.round(n) / multiplicator;
    return +test.toFixed(digits);
}

/** Format a duration in seconds as a compact "Xd Xh Xm Xs" string. */
export function readableSeconds(t: number): string {
    let seconds = Math.round(t);
    let minutes = Math.floor(seconds / 60);
    let hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    hours = hours - days * 24;
    minutes = minutes - days * 24 * 60 - hours * 60;
    seconds = seconds - days * 24 * 60 * 60 - hours * 60 * 60 - minutes * 60;
    if (days > 0) {
        return days + 'd ' + hours + 'h ' + minutes + 'm ' + seconds + 's';
    }
    if (hours > 0) {
        return hours + 'h ' + minutes + 'm ' + seconds + 's';
    }
    if (minutes > 0) {
        return minutes + 'm ' + seconds + 's';
    }
    return seconds + 's';
}

/**
 * Format a hashrate (in MH/s, the portal's internal unit) as a human-readable
 * string. Used for both pool/worker and network hashrates, which historically
 * shared an identical implementation.
 */
/** Comparator that orders Redis block keys ("...:...:height") by height, descending. */
export function sortBlocks(a: string, b: string): number {
    const as = parseInt(a.split(':')[2]);
    const bs = parseInt(b.split(':')[2]);
    if (as > bs) return -1;
    if (as < bs) return 1;
    return 0;
}

/*
 * Two stats reads used to grow with the pool: the share window (one entry
 * per share, ~150 per connection in a 10-minute window at a 4 s share
 * target) and the pending blocks. Every pool host reads the shared Redis
 * each stats tick, so these Lua scripts do the work inside Redis and send
 * back a few kilobytes whatever the number of rigs.
 */

/*
 * KEYS[1] <coin>:hashrate, ARGV[1] the window start in seconds. Sums the
 * entries ("diff:worker:ms", a negative diff is an invalid share) per worker
 * and per miner (the worker name before its first dot), in the same order
 * stats summed them before, so the sums are the same doubles. They come back
 * as %.17g strings, which turn back into exactly the same double. A worker's
 * diff is the raw first field of its newest share.
 * Reply: {total, {worker, shares, invalid, diff, ...}, {miner, shares, invalid, ...}}
 */
export const SHARE_WINDOW_SCRIPT = `
local entries = redis.call('ZRANGEBYSCORE', KEYS[1], ARGV[1], '+inf')
local function num(x) return string.format('%.17g', x) end
local total = 0
local wAt, wName, wShares, wInvalid, wDiff = {}, {}, {}, {}, {}
local mAt, mName, mShares, mInvalid = {}, {}, {}, {}
for _, entry in ipairs(entries) do
  local c1 = string.find(entry, ':', 1, true)
  local d = c1 and tonumber(string.sub(entry, 1, c1 - 1))
  if d and d == d then
    local c2 = string.find(entry, ':', c1 + 1, true)
    local worker = string.sub(entry, c1 + 1, (c2 or 0) - 1)
    local dot = string.find(worker, '.', 1, true)
    local miner = dot and string.sub(worker, 1, dot - 1) or worker
    local w = wAt[worker]
    if not w then
      w = #wName + 1
      wAt[worker] = w
      wName[w] = worker
      wShares[w] = 0
      wInvalid[w] = 0
    end
    wDiff[w] = string.sub(entry, 1, c1 - 1)
    local m = mAt[miner]
    if not m then
      m = #mName + 1
      mAt[miner] = m
      mName[m] = miner
      mShares[m] = 0
      mInvalid[m] = 0
    end
    if d > 0 then
      total = total + d
      wShares[w] = wShares[w] + d
      mShares[m] = mShares[m] + d
    else
      wInvalid[w] = wInvalid[w] - d
      mInvalid[m] = mInvalid[m] - d
    end
  end
end
local workers, miners = {}, {}
for w = 1, #wName do
  workers[#workers + 1] = wName[w]
  workers[#workers + 1] = num(wShares[w])
  workers[#workers + 1] = num(wInvalid[w])
  workers[#workers + 1] = wDiff[w]
end
for m = 1, #mName do
  miners[#miners + 1] = mName[m]
  miners[#miners + 1] = num(mShares[m])
  miners[#miners + 1] = num(mInvalid[m])
end
return {num(total), workers, miners}
`;

/** The share window as SHARE_WINDOW_SCRIPT summed it. */
export function readShareWindow(reply: any) {
    const [total, workers, miners] = reply as [string, string[], string[]];
    const sums = {
        shares: Number(total),
        workers: [] as Array<{
            name: string;
            shares: number;
            invalidshares: number;
            diff: number;
        }>,
        miners: [] as Array<{
            name: string;
            shares: number;
            invalidshares: number;
        }>
    };
    for (let i = 0; i < workers.length; i += 4) {
        sums.workers.push({
            name: workers[i],
            shares: Number(workers[i + 1]),
            invalidshares: Number(workers[i + 2]),
            // for display: the difficulty of its newest share
            diff: Number(Math.abs(Number(workers[i + 3])).toPrecision(6))
        });
    }
    for (let i = 0; i < miners.length; i += 3) {
        sums.miners.push({
            name: miners[i],
            shares: Number(miners[i + 1]),
            invalidshares: Number(miners[i + 2])
        });
    }
    return sums;
}

/*
 * The most pending blocks stats returns. Blocks leave the pending set once
 * they mature (VBC: 120 confirmations), so it normally holds far fewer and
 * comes back whole; the cap only matters when maturing stops and the set
 * keeps growing. Its count still comes from the set.
 */
export const RECENT_PENDING = 200;

/*
 * KEYS[1] <coin>:blocksPending, KEYS[2] <coin>:blocksPendingConfirms,
 * ARGV[1] the most blocks to return: the newest by height (the third field
 * of "hash:tx:height:..."), and the confirmations of those blocks only.
 * Reply: {{block, ...}, {hash, confirmations, ...}}
 */
export const PENDING_BLOCKS_SCRIPT = `
local blocks = redis.call('SMEMBERS', KEYS[1])
local limit = tonumber(ARGV[1])
if #blocks > limit then
  local height = {}
  for _, b in ipairs(blocks) do
    local c1 = string.find(b, ':', 1, true)
    local c2 = c1 and string.find(b, ':', c1 + 1, true)
    local c3 = c2 and string.find(b, ':', c2 + 1, true)
    local h = c2 and tonumber(string.sub(b, c2 + 1, (c3 or 0) - 1))
    if not h or h ~= h then h = 0 end
    height[b] = h
  end
  table.sort(blocks, function(a, b) return height[a] > height[b] end)
  for i = #blocks, limit + 1, -1 do blocks[i] = nil end
end
local confirms = {}
for _, b in ipairs(blocks) do
  local c1 = string.find(b, ':', 1, true)
  local hash = c1 and string.sub(b, 1, c1 - 1) or b
  local c = redis.call('HGET', KEYS[2], hash)
  if c then
    confirms[#confirms + 1] = hash
    confirms[#confirms + 1] = c
  end
end
return {blocks, confirms}
`;

/** The pending blocks as PENDING_BLOCKS_SCRIPT returned them, newest first. */
export function readPendingBlocks(reply: any) {
    const [blocks, flat] = reply as [string[], string[]];
    const confirms: Record<string, string> = {};
    for (let i = 0; i < flat.length; i += 2) confirms[flat[i]] = flat[i + 1];
    return { blocks: blocks.sort(sortBlocks), confirms };
}

/** Comparator that orders workers by ascending hashrate. */
export function sortWorkersByHashrate(
    a: { hashrate: number },
    b: { hashrate: number }
): number {
    if (a.hashrate === b.hashrate) {
        return 0;
    } else {
        return a.hashrate < b.hashrate ? -1 : 1;
    }
}

/**
 * Coin/satoshi conversions bound to a coin's magnitude (satoshis per coin).
 *
 * stats and paymentProcessor both need these, but they source the magnitude
 * differently: stats assumes the usual 1e8, while paymentProcessor derives it
 * at runtime from the daemon's `getbalance` precision and only knows it after
 * that call returns. Passing a getter keeps that late binding intact — the
 * helpers always read the current value — instead of each module carrying its
 * own copy of the arithmetic.
 */
export function createCoinAmounts(magnitude: number | (() => number)) {
    const current =
        typeof magnitude === 'function' ? magnitude : () => magnitude;
    const precision = () => current().toString().length - 1;

    return {
        /** Satoshis to coins, rounded to the coin's precision. */
        satoshisToCoins(satoshis: number): number {
            return roundTo(satoshis / current(), precision());
        },
        /** Coins to whole satoshis. */
        coinsToSatoshies(coins: number): number {
            return Math.round(coins * current());
        },
        /** Round a coin amount to the coin's precision. */
        coinsRound(amount: number): number {
            return roundTo(amount, precision());
        }
    };
}

/**
 * Hashrate formatting lives in stratum-pool so the library's startup banner and
 * the website render identical strings; re-exported here under the portal's
 * historical name.
 */
export { getReadableHashRateString as readableHashRateString } from './util.ts';
