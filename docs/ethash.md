# Ethash / Etchash pools

NAMP serves the Ethash family (Ethereum, Ethereum Classic, VirBiCoin, …)
through a separate path from the Bitcoin-family coins, because the work model
is different: there is no coinbase to build, no merkle tree and no header for
the pool to serialize. The daemon hands out sealed work and the miner returns
the nonce it found.

```
eth_getWork    -> [headerHash, seedHash, boundary, blockNumber]
eth_submitWork <- [nonce, headerHash, mixHash] -> true when accepted
```

## Daemon requirements

**The node must be started with the miner engaged but no local threads:**

```bash
gvbc --http --http.addr 127.0.0.1 --http.api eth,net,web3 \
     --mine --miner.threads=0 --miner.etherbase 0xYourPoolAddress
```

- `--mine` is what makes the node _prepare_ sealing work; without it
  `eth_getWork` answers `no mining work available yet` and the pool cannot
  start.
- `--miner.threads=0` stops the node from solving that work itself. Leaving
  the node mining with threads means it competes with your miners for the
  same blocks.
- `--miner.etherbase` is the address the block reward is paid to.
- The pool sends `Content-Type: application/json` on every RPC because
  geth-family nodes reject anything else.

## Pool configuration

```json
{
    "coin": "virbicoin.json",
    "ports": { "3333": { "diff": 4000000000 } },
    "daemons": [
        { "host": "127.0.0.1", "port": 8329, "user": "", "password": "" }
    ]
}
```

With two nodes in `daemons` the second stands by for the first, as described in
[guide.md](guide.md#several-daemons). Start both with `--mine` and the same
`--miner.etherbase`: a node whose blocks pay another address than the pool's is
not used, nor is one with another `eth_chainId`. A node that does not know
`eth_chainId` is told apart by its height alone. A node that answers
`eth_getWork` without work is given the pool's address with
`miner_setEtherbase` and `miner_start(0)` when its `miner` API is open, also
while it stands by, so that it has work when it takes over: list no node whose
etherbase belongs to anything else. A solution goes to every node, since each
of them may have made the work, and one that takes it is enough. Payments stay
with `paymentProcessing.daemon`, or with the first node when that is not set:
that node needs the key of the pool's address (see below).

`diff` is the share difficulty each miner hashes against (for eth-proxy miners
the lowest one of all ports, see [Miner setup](#miner-setup)). The pool sends
it to the miner and decides separately whether a share also solved the block.

The share boundary is never tighter than the network's. Miners submit only
what clears the target they were given, so a port difficulty above the
network difficulty would make them discard the block solutions that fall
between the two — on a small chain, nearly all of them. Such a port is capped
at the network difficulty (shares are credited at it, and varDiff will not
raise a miner past it) and the pool says so at startup. Size the ports for
the chain you actually serve: a 2 MH/s network wants diffs in the millions,
not the billions.

Ports take the same knobs as the Bitcoin-family stratum
(pool_configs/examples/virbicoin.json shows the full shape):

- **varDiff** retargets each EthereumStratum miner toward `targetTime` seconds
  per share within `[minDiff, maxDiff]`; the new difficulty comes with the
  next work. This is what keeps one port usable for rigs of very different
  sizes and the hashrate chart smooth.
- **banning** applies the standard policy: after `checkThreshold` shares, an
  IP whose invalid percentage exceeds `invalidPercent` is banned for `time`
  seconds (with the verdict still delivered before the socket closes).
- **connectionTimeout** drops miners that stopped talking.

Coin definitions take an optional `epochLength`:

| Chain                        | epochLength     | Note                        |
| ---------------------------- | --------------- | --------------------------- |
| Ethash (Ethereum, VirBiCoin) | 30000 (default) |                             |
| Etchash (Ethereum Classic)   | 60000           | ECIP-1099 halves DAG growth |

## Miner setup

Every stratum port speaks two dialects, and the miner chooses:

| Dialect                                         | Difficulty                                |
| ----------------------------------------------- | ----------------------------------------- |
| **EthereumStratum/1.0.0** (NiceHash's)          | The `diff` of its port, and the `varDiff` |
| **eth-proxy**, the default of most mining tools | The lowest `diff` of all ports, fixed     |

```bash
# EthereumStratum/1.0.0
lolMiner -a ETHASH --ethstratum ETHV1 -p pool-host:3333 -u 0xYourWallet.rig1
t-rex -a ethash -o stratum2+tcp://pool-host:3333 -u 0xYourWallet -w rig1
ethminer -P stratum2+tcp://0xYourWallet.rig1@pool-host:3333

# eth-proxy
lolMiner -a ETHASH -p pool-host:3333 -u 0xYourWallet.rig1      # --ethstratum ETHPROXY, the default
rigel -a etchash -o stratum+tcp://pool-host:3333 -u 0xYourWallet.rig1
t-rex -a ethash -o stratum+tcp://pool-host:3333 -u 0xYourWallet -w rig1
ethminer -P stratum1+tcp://0xYourWallet.rig1@pool-host:3333
# ASIC web UI: stratum+tcp://pool-host:3333, worker 0xYourWallet.rig1
```

With EthereumStratum each connection has an extranonce, as in the Bitcoin
stratum: all its nonces begin with that, so what it solves is its own, and its
difficulty can be its own too. An eth-proxy miner chooses its whole nonce, and
what it solves is good on every connection of the pool. So all eth-proxy
connections have one and the same difficulty, and a rig that is too fast for
it takes EthereumStratum. Give every server of a pool the same `ports`: the
lowest `diff` has to be the same on all of them.

Redis holds the extranonces (`<coin>:extraNonce:<extranonce>`), so that no two
connections of a pool have the same one: each for ten minutes, and that begins
again every 30 seconds while the connection lasts. When a failover of Redis has
lost one and another connection has it since, the older connection is closed,
and its miner connects again. NiceHash gets shorter ones than other miners, two
bytes instead of three. It wants a difficulty of at least 2, which is a `diff`
of 8 600 000 000, on a network that is not easier than that.

Size the ports for the hardware of the day. Ethash difficulty is counted in
hashes, so a port's `diff` is simply hashrate × seconds per share: a
130 MH/s RTX 4090 at 4 s wants about 5 × 10⁸, an Antminer E9 Pro (3.7 GH/s)
or E11 (9.5 GH/s) 10¹⁰–10¹¹, and a fixed port for ASIC farms 10¹¹ and up —
which is what the VirBiCoin production pool runs (2 G and 44 G with varDiff,
99 G fixed). Etchash's halved epoch length keeps the ETC DAG under 4 GB for
years, so 4 GB cards and older ASICs remain usable there.

EthereumStratum/2.0.0 (`mining.hello`) and the plain stratum
(`mining.subscribe` without a version) are **not** spoken; a miner that tries
one is answered `method not supported` and logged.

An eth-proxy miner logs in with `eth_submitLogin`, receives work unsolicited
(id 0) on every new block, and submits with `eth_submitWork`; the messages of
both dialects are at the top of `src/ethashStratum.ts`. `eth_submitHashrate`
is acknowledged but only informational.

The ports listen on IPv6 and IPv4 alike, so a pool hostname with an AAAA
record works for miners that resolve it over IPv6 (most do, and few fall back
to IPv4 when refused). Open the ports in both firewall families.

## How a share is checked

An eth-proxy miner sends the mix of its solution along. Such a share, block
candidate or not, has to pass two checks:

1. A keccak-only check against the miner's boundary — no DAG, no cache,
   microseconds. It turns most bad shares away.
2. The cache-backed check that proves the mix really came from the DAG. A
   miner can invent a mix that passes the first check, with no Ethash done,
   but not one that survives this. The epoch's light cache is built once
   (about a second) and kept; after that the check costs about 2 ms a share.

With EthereumStratum the miner sends no mix. The pool computes it first, which
takes as long as the second check, and then makes the first one. A bad share
costs as much as a good one here; `banning` and the limit of 600 messages in
ten seconds for a connection keep that small.

Only then is the share credited or, when it clears the network boundary too,
handed to `eth_submitWork`, where anything other than a literal `true` counts
as a rejection.

Nodes that mine to the same address usually hand out the same header. One
solution is therefore good at every fork and every server of a pool, and Redis
keeps it from being counted more than once: `<coin>:solutions:<header>` holds
the solutions counted for a work until an hour after the last one. A repeat
that reaches another process is answered with `true` like any share, but not
credited, and the log says so. The same goes for a solution whose nonce begins
with the extranonce of an EthereumStratum connection, when it comes in through
another one. An eth-proxy miner comes upon such a nonce by chance too: for each
of those connections that is one in 16.8 million of its solutions (one in
65 536 for one of NiceHash).

The share and the block are counted apart. When one server's node refuses a
block that another's accepts, the solution is one share and one block. Two
solutions of the same work are two shares, but only the first becomes a pending
block.

## Block maturity and payouts

An Ethash block pays its reward to the node's etherbase, so there is no
wallet transaction for the pool to watch. NAMP's ethash payment processor
follows the open-ethereum-pool model instead — enable it per pool:

```json
"paymentProcessing": {
    "enabled": true,
    "paymentInterval": 600,
    "blockCheckInterval": 60,
    "minConf": 120,
    "blockReward": 2,
    "minimumPayment": 0.5,
    "accountPassword": "optional keystore password"
}
```

Two clocks, because maturity and money are different jobs:

- **`blockCheckInterval`** (seconds, default `min(paymentInterval, 60)`,
  floor 15) — how often matured blocks are resolved, credited to balances
  and moved out of the pending list. Keep this short: it is what the UI's
  block list reflects, and it costs only chain reads.
- **`paymentInterval`** (seconds, floor 30) — how often balances at or above
  `minimumPayment` are actually sent. Long intervals here are normal; they
  batch transfers and save fees, and they no longer leave matured blocks
  showing as pending while they wait.

A payout is signed first (`eth_signTransaction`), then written to Redis with all
that the books get for it (`<coin>:paymentSending`), then sent; then the books
take it, once, and the key goes with that. When the node's answer is lost, Redis
fails or namp is killed in the middle of it, the next payment run, also the one
of a new payment process, goes on with the same transaction, and sends it again
if the node does not have it. The chain takes a signed transaction once: nobody
is paid twice, and no payout is missing in the books.

While the node refuses it, the other payouts wait, and each run says why
(`… cannot be sent yet (…)`). When another transaction from the pool's address
has its nonce, the payout is made again, with a new one, 100 blocks later. (For
that the node needs the state of 100 blocks ago. One that does not keep it says
so in that line, and the payouts go on waiting: `DEL <coin>:paymentSending` when
that transaction is 100 blocks deep.) If it waits for another reason that does not go away, use up the nonce
yourself: set `paymentProcessing.enabled` to `false` and start namp again, see
that the key is still there, send 0 from the pool's address to itself with the
`nonce` that the key has, and turn payments on again. Before you go back to an
older version of namp, or Redis to an older copy of its data, see
[the guide](guide.md#when-the-answer-to-a-payment-is-lost).

`blockReward` is the flat per-block subsidy. Chains that step their subsidy
down over time declare a schedule in the **coin definition** instead, and it
takes precedence; the entry with the highest height at or below the block
applies (see coins-examples/virbicoin.json for the full VirBiCoin schedule
taken from go-virbicoin's calcBlockReward):

```json
"blockRewardSchedule": [
    { "height": 0, "reward": 8 },
    { "height": 4200000, "reward": 7 }
]
```

Uncle credits scale with the reward of the block that included the uncle,
matching the consensus formula.

### Pool fees

The pool's cut comes from `rewardRecipients` in the pool config, the same key
the Bitcoin-family pools use, and is taken off each block before miners are
paid:

```json
"rewardRecipients": { "0xYourFeeAddress": 1.0 }
```

Each recipient is credited in the same ledger as a miner, so the fee is paid
out by the normal payout run. Keys that are not addresses are ignored, which
is what keeps the `_comment` in the shipped example from being treated as a
recipient.

### Payment modes

`paymentMode` selects how each matured block is divided:

| Mode             | Who gets paid                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prop` (default) | The block's round shares, proportionally                                                                                                                               |
| `solo`           | The block finder takes the entire reward                                                                                                                               |
| `pplns`          | The last-N-shares window snapshotted at find time; `pplns.n` sizes the window as N x the block's difficulty (share difficulty already counts hashes, so no multiplier) |

An empty PPLNS window (fresh pool) falls back to the round shares rather
than burning the block.

Each cycle, every pending block candidate old enough (`minConf`
confirmations) is resolved against the chain itself:

| On chain                                   | Credit                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| The block at that height carries our nonce | `blockReward` + tx fees + uncle-inclusion bonus (`blockReward/32` each) |
| An uncle within 7 blocks carries our nonce | `blockReward × (8 − depth) / 8`                                         |
| Neither                                    | Orphan — see below                                                      |

Credits are split over the block's round shares in **wei** (BigInt; a float
cannot represent wei) and kept in coins, with 8 decimals, in
`<coin>:balances`.

The pool can have several blocks at one height: one in the chain and the others
its uncles. They share one round of shares, so a height is settled as a whole:
once every block that the pool has there is decided, each reward is split over
the same shares, and everything is written to Redis in one `MULTI`. If the node
cannot answer for one of them, the whole height waits for the next run. The shares
return to the current round only if every block of the height is an orphan. A
block whose round has no shares on record is credited to its finder, and the
log says `has no shares on record`.

Payouts aggregate every rig of a wallet, and any wallet at or above
`minimumPayment` is paid with a single transaction from the pool `address`,
which the node signs (`eth_signTransaction`): it **must be an account the node
holds a key for**. Check the two agree before you rely on payouts:

```bash
curl -s -X POST -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","method":"eth_accounts","params":[],"id":1}' \
  http://127.0.0.1:8545
```

If the pool `address` is not in that list, either set it to one that is, or
import the key (`gvbc account import`). NAMP checks this at startup and says
so rather than letting the mismatch surface hours later as "no key for given
address". That means **the node must hold the pool address's key** (import
it into the node keystore); set `accountPassword` to have NAMP unlock it
with `personal_unlockAccount` first (requires the `personal` API), or keep
the account unlocked with `--unlock`. Payments are recorded in
`<coin>:payments` for the web UI.

## Upgrading from a pre-1.1.0 ledger

Before v1.1.0 the Ethash payment processor wrote `<coin>:balances` in **wei**,
while the rest of the portal reads that field in **coins**. If your pool
credited any balance before upgrading, those entries are 10^18 times too
large and the pool will refuse to pay them, logging the worker and this
section.

Convert them once, with the pool stopped:

```bash
redis-cli -h <host> hgetall <coin>:balances     # inspect first

# For each wei-format entry, set the coin value:
redis-cli -h <host> hset <coin>:balances "0xwallet.rig" 391
```

Balances credited after the upgrade are already in coins, so an entry may be
a _sum_ of both — for example `242000000000000000149` is 242 VBC of legacy wei
plus 149 VBC credited since, i.e. 391 VBC. Cross-check against the pool's
confirmed blocks (`scard <coin>:blocksConfirmed` x the block reward) before
writing the value.
