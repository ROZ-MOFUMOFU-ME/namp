# NAMP operator guide

NAMP is a complete mining pool in one repository: the portal (stats,
payments, web UI), the Bitcoin-family stratum engine, the Ethash engine and
the native hashing addon, run as one Node application. This guide takes a
pool from an empty server to a running portal. Adding a chain is covered in
[adding-a-coin.md](adding-a-coin.md); the other documents are listed in the
[README](../README.md#documentation).

Only tagged releases are considered stable: configuration keys and the Redis
schema can change between them, so read the release notes before pulling new
code into a production pool.

## Requirements

- A synced coin daemon per pool, with RPC enabled and a wallet holding the
  pool address (see [adding-a-coin.md](adding-a-coin.md#1-run-the-daemon)).
- [Node.js](https://nodejs.org/) **22.18 or newer** — tested on 22, 24 and 26. The backend is TypeScript run directly by Node's type stripping, so
  there is no build step for it.
- [Redis](https://redis.io/) **6.2 or newer** (the portal uses node-redis 6).
  Bind it to localhost or a private network and set a password; the pool,
  the website and the payment processor all keep their state there
  ([security.md](security.md)).
- A C/C++ toolchain with C++20 and Python 3 for the hashing addon:
  `build-essential python3` on Debian/Ubuntu. GCC 12 through 14 are verified
  against the addon's known-answer vectors.

## Install

```bash
git clone https://github.com/ROZ-MOFUMOFU-ME/namp.git
cd namp
npm install     # dependencies + the native hashing addon
npm run build   # the web UI (Vite + React) into web/dist
```

`npm install` compiles the addon in `native/`; a failure there is almost
always a missing compiler or Python. The web UI is the stack's only build
step; rebuild it after pulling changes under `web/`.

Everything is driven from the repo root:

| Command                   | What it does                                                       |
| ------------------------- | ------------------------------------------------------------------ |
| `npm start`               | Run the portal (`node src/init.ts`)                                |
| `npm run build`           | Build the web UI                                                   |
| `npm run web:dev`         | Vite dev server on :5173, proxying `/api` to a running portal      |
| `npm run check:config`    | Parse every config file the portal reads (also part of `npm test`) |
| `npm test`                | The whole test suite (hashing vectors, stratum, portal, payments)  |
| `npm run typecheck`       | `tsc --noEmit` for the backend and the web UI                      |
| `npm run lint` / `format` | ESLint / Prettier                                                  |
| `npm run rebuild:native`  | Recompile the addon (after `native/` changes or a Node upgrade)    |
| `npm run sv2:keygen`      | Print a Stratum V2 authority key pair for a pool config            |

## Configure

Three kinds of JSON, all read at startup. Comments (`//`, `/* */`) are
allowed in every one of them, and `_comment_*` keys are ignored.

| File                       | Purpose                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `config.json`              | The portal: logging, Redis, website, clustering, price feed, defaults every pool inherits    |
| `coins/<name>.json`        | A chain: algorithm, magic bytes, address parameters — [adding-a-coin.md](adding-a-coin.md)   |
| `pool_configs/<name>.json` | A pool on that chain: ports, payouts, daemons. One file per pool; `enabled: false` parks one |

Only the examples are committed (`config_example.json`,
`coins/coins-examples/`, `pool_configs/examples/`); your copies are
git-ignored.

### Portal config

```bash
cp config_example.json config.json
```

```javascript
{
    "logLevel": "debug",            // debug | warning | error
    "logColors": true,              // off when logging to a file

    /* Localhost command socket: profit switching and the admin API send
       coin-switch and reload commands through it. */
    "cliPort": 17117,

    /* One stratum worker per CPU core ("auto") or a fixed count. The
       kernel load-balances miners across the forks; the website, payment
       processor and CLI run as their own processes. */
    "clustering": { "enabled": true, "forks": "auto" },

    /* Every pool config inherits these unless it sets its own. */
    "defaultPoolConfigs": {
        // "blockRefreshInterval": 500, // ms between getblocktemplate polls; left out: a fifth of the block time, 1 to 5 s
        "jobRebroadcastTimeout": 55,    // s without a new block before the job is re-sent (miners drop silent pools)
        "connectionTimeout": 600,       // s of silence before a worker is disconnected
        "emitInvalidBlockHashes": false,
        "validateWorkerUsername": true, // miners must log in with a valid address
        "tcpProxyProtocol": false,      // true behind HAProxy send-proxy, or you ban your own IP
        "banning": {
            "enabled": true,
            "time": 600,            // s a banned IP stays banned
            "invalidPercent": 50,   // invalid-share ratio that triggers a ban
            "checkThreshold": 500,  // shares before the ratio is checked
            "purgeInterval": 300    // s between purges of expired bans
        }
    },

    "website": {
        "enabled": true,
        "host": "0.0.0.0",          // 127.0.0.1 behind nginx (reverse-proxy.md)
        "port": 8080,
        "stratumHost": "pool.example.com", // shown on the Getting Started page; also the default blockIdentifier
        "branding": { ... },        // see "Branding" below; config_example.json has every key
        "stats": {
            "updateInterval": 30,           // s between stats snapshots (and SSE pushes)
            "historicalRetention": 28800,   // s of history kept for the charts
            "hashrateWindow": 600           // s of shares used for hashrate figures
        },
        "adminCenter": { "enabled": false, "password": "password" }, // /admin and the admin API
        "tlsOptions": { "enabled": false, "cert": "", "key": "" }   // serve the site over HTTPS directly
    },

    /* One Redis for everything; pools may override with their own "redis".
       REDIS_HOST / REDIS_PORT / REDIS_PASSWORD in the environment win. */
    "redis": { "host": "127.0.0.1", "port": 6379, "password": "" },

    /* Algorithm-switching ports: miners connect per algorithm and the
       portal points them at the current best coin for it (profitSwitch).
       Off by default. */
    "switching": { "switch1": { "enabled": false, "algorithm": "sha256", "ports": { "3333": { "diff": 10, "varDiff": { ... } } } } },
    "profitSwitch": { "enabled": false, "updateInterval": 600, "threshold": 1.05 },

    /* Prices for the ticker, /api/prices and profit switching: CoinGecko
       and CoinPaprika, tried in order per symbol. */
    "priceFeed": {
        "enabled": false,
        "providers": ["coingecko", "coinpaprika"],
        "vsCurrency": "usd",
        "updateInterval": 300,
        "coins": { "BTC": { "coingecko": "bitcoin", "coinpaprika": "btc-bitcoin" } }
    },

    /* Log each pool wallet's balance to Redis (stats.pools[coin].walletBalance,
       the nomp_pool_wallet_balance metric). */
    "balanceLog": { "enabled": false, "interval": 300, "historyRetention": 86400 }
}
```

### Coin definition

```bash
cp coins/coins-examples/bitcoin.json coins/
```

The file names the algorithm, the P2P magic bytes, the address parameters
and the explorer and miner links for one chain. Every field, the
[version-rolling (AsicBoost)](adding-a-coin.md#version-rolling-overt-asicboost)
mask that SHA-256 ASICs need, and the list of algorithm names are in
[adding-a-coin.md](adding-a-coin.md#2-write-the-coin-definition). Eleven
examples ship (Bitcoin, BitZeny, Koto, MonaCoin, VIPSTARCOIN, Sugarchain,
Bellcoin, Yenten, KumaCoin, Susucoin, VirBiCoin), with testnet variants under
`coins/coins-examples-testnet/`.

### Pool config

```bash
cp pool_configs/examples/bitcoin.json pool_configs/
```

```javascript
{
    "enabled": true,
    "coin": "bitcoin.json",         // the coin definition, relative to coins/ ("testnet/bitcoin.json" for a testnet copy)

    "blockIdentifier": "",          // text embedded in the coinbase; "" uses website.stratumHost
    "address": "bc1q...",           // pool wallet address (must be in the daemon's wallet); block rewards land here
    "rewardRecipients": {           // pool fees as coinbase outputs: address -> percent of the block
        "bc1q...fee": 1.0
    },

    /* Koto / Zcash-family pools only: */
    // "zAddress": "",              // shielded address the rewards are moved through
    // "tAddress": "",              // transparent address payouts are sent from (not the pool address)
    // "walletInterval": 2.5,       // minutes between shielding operations
    // "urlInsight": "",            // alternative Insight explorer

    "paymentProcessing": {
        "enabled": true,
        "paymentMode": "solo",      // prop | pplnt | pplns | solo | pps | dpps | fpps | ppsplus | smpps | esmpps (payment-schemes.md)
        "pplns": { "n": 2, "maxLogLength": 100000 },    // per-mode settings; the examples carry every mode's block
        "minConf": 101,             // confirmations before a block pays out: at least the coinbase maturity
        "paymentInterval": 600,     // s between payout runs
        "minimumPayment": 0.001,    // coins; smaller balances carry over
        "maxBlocksPerPayment": 3,
        /* The payment processor opens its OWN daemon connection; filling
           in `daemons` below but leaving this one at the example values
           keeps mining working while every payout fails. */
        "daemon": { "host": "127.0.0.1", "port": 8332, "user": "rpcuser", "password": "rpcpassword" }
    },

    /* TLS for ports marked tls:true. Most miners only speak plaintext,
       so keep the main ports plain and add TLS ones (stratum-tls.md). */
    "tlsOptions": { "enabled": false, "serverKey": "", "serverCert": "", "ca": "" },

    /* Stratum V2 identity for ports marked sv2:true (stratum-v2.md):
       npm run sv2:keygen prints the pair; miners get the public key. */
    "sv2": { "authoritySecretKey": "", "certificateValiditySeconds": 86400 },

    /* One entry per stratum port. diff is the starting share difficulty;
       varDiff retargets each miner toward targetTime seconds per share
       inside [minDiff, maxDiff]. Sizing: adding-a-coin.md. */
    "ports": {
        "3333": {
            "diff": 2048,
            "tls": false,
            "varDiff": {
                "minDiff": 128,
                "maxDiff": 1048576,
                "targetTime": 15,
                "retargetTime": 60,
                "variancePercent": 30
            }
        },
        "3334": { "diff": 262144, "tls": false, "varDiff": { "minDiff": 65536, "maxDiff": 268435456, "targetTime": 15, "retargetTime": 60, "variancePercent": 30 } },
        "3336": { "sv2": true, "diff": 262144, "varDiff": { "minDiff": 128, "maxDiff": 268435456, "targetTime": 15, "retargetTime": 60, "variancePercent": 30 } }
    },

    /* HTTP getwork bridge for miners that cannot speak the qtum-style
       stratum (VIPSTARCOIN). Same per-port shape; leave disabled otherwise. */
    "getwork": { "enabled": false, "ports": { "3336": { "diff": 0.5, "tls": false } } },

    "poolId": "main",               // region label when several stratum instances serve one coin

    "daemons": [                    // the first does the work, any others stand by (see Several daemons)
        { "host": "127.0.0.1", "port": 8332, "user": "rpcuser", "password": "rpcpassword" }
    ],

    /* Peer connection to the daemon for instant block notifications
       (needs peerMagic in the coin definition). host is the first daemon's
       and port the one that daemon listens on, unless written here. */
    "p2p": { "enabled": true, "disableTransactions": true }
}
```

Any key of `defaultPoolConfigs` (`banning`, `connectionTimeout`,
`blockRefreshInterval`, `jobRebroadcastTimeout`, `validateWorkerUsername`,
`tcpProxyProtocol`, `redis`) can be set here to override the portal default
for this pool. Ethash pools use a smaller shape described in
[ethash.md](ethash.md#pool-configuration).

### Several daemons

Write two daemons of the coin in `daemons`, the preferred one first, and the
pool goes on when one of them is gone:

```json
"daemons": [
    { "host": "127.0.0.1", "port": 8332, "user": "rpcuser", "password": "rpcpassword" },
    { "host": "10.0.0.2", "port": 8332, "user": "rpcuser", "password": "rpcpassword" }
]
```

- One daemon does the work, the others stand by. Every stratum worker looks at
  all of them every 5 seconds. After three bad looks in a row the first good
  one in the list takes over: the miners stay connected and get a job from
  it. A look is bad when the daemon does not answer within 5 seconds, gives
  no block template or an empty one, does not accept the pool `address`
  (another coin's daemon), is on another chain (a testnet, or a fork with a
  genesis block of its own), is more than 5 blocks behind the furthest that
  any of them has been on the pool's chain since that worker started, or
  still lacks a block that another one had at the look before.
- Each stratum worker settles the pool's chain at the first look at which a
  daemon names its genesis block and its height: it is the chain of the first
  such daemon in the list, and stays until the worker is started again. So
  make sure that every daemon in the list is on the right chain: when the
  others do not answer at that look, any one of them can settle it, and one
  that names another genesis block never does the work. A fork that shares the
  genesis block, and a daemon that cannot name it, are told apart by their
  height alone.
- A daemon further up in the list takes over again once it was good for 10
  minutes. At start the pool takes the first good one, and waits while there
  is none. Later, while none is good, it keeps the one it has, also when that
  one has fallen behind; one that is more than 5 blocks behind does not take
  over, also when it is the only one that answers.
- A found block goes to all of them, and is recorded as soon as one of them
  has it, also on a side branch, where it may win yet. A daemon that refused
  the block has to have it on its main chain, for a daemon keeps a block that
  it refused too. One that hangs has 10 minutes to go on and take it. When
  none of them has it, the log names the block (`No daemon took the block …`),
  and only the share counts.
- A request to one of several daemons is given up after 30 seconds without an
  answer, and the questions about a found block after 10 minutes. With one
  daemon a request waits for its answer as long as it always did.
- The P2P connection moves along. `p2p.host` and `p2p.port` are for the first
  daemon; the others are reached at their own `host` and at the same port, or
  at the `p2pPort` of their entry. Write both if the ports differ: an
  automatic `p2p.port` is that of the first daemon that answers.
- Payments do not move: `paymentProcessing.daemon` is the one daemon whose
  wallet holds `address`. While it is down nothing is paid, and the blocks
  found meanwhile stay pending until it is back: then a block on its chain is
  credited as usual, and one that lost is given up once that daemon is 100
  blocks past it and has another block at its height. The other daemons need
  no wallet, except on a PoS chain, where the pool reads the public key of
  `address` from it.

The log names the daemon in use (`Working with daemon 1 (10.0.0.2:8332) now,
no longer with daemon 0 (127.0.0.1:8332)`) and says why one is of no use. RPC
is plain HTTP: between hosts use a private network or a tunnel, and let only
the pool's host in (`rpcallowip` and the firewall).

### Settings namp works out

At start, before it forks anything, the master asks each pool's daemon (the
first that answers) for what a config would otherwise have to spell out, and
logs the result (`Automatic settings: …`):

| Setting                                                         | Left out (or `"auto"`)                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `coin.blockTime`                                                | The average spacing of the last 1,000 blocks. PoS/PoW chains are not measured: write their PoW spacing.                   |
| `blockRefreshInterval`                                          | A fifth of the block time, 1 to 5 s (Ethash pools: `eth_getWork` every 500 ms).                                           |
| `p2p.host`, `p2p.port`                                          | The first daemon's host; the port that the first daemon that answers advertises, or the one its inbound peers came in on. |
| `coin.getInfo`, `coin.noNetworkInfo`, `coin.noGetnetworkhashps` | Set for a daemon that answers "Method not found" to `getblockchaininfo`, `getnetworkinfo`, `getnetworkhashps`.            |

A value written in the config always wins. When no daemon can be reached at
start, these stay at their old defaults until the next start, also when a
daemon comes back. A pool with one daemon does not start then either; one
with several starts as soon as one of them is good, with those defaults, so
write the settings that matter into its config. A daemon behind NAT with no
inbound peers cannot name its P2P port: the log says so, and `p2p.port` has to
be written.

Difficulty units: on `sha256` a share of difficulty 1 is 2³² hashes; scrypt
and the yescrypt/yespower family count 2¹⁶ hashes per difficulty unit. The
pool sums difficulty, not share count — a miner submitting ten shares at 0.1
and one submitting one share at 1.0 have done the same work.

### Block notifications and admin commands

New blocks arrive over P2P the moment the daemon sees them (`p2p.enabled`),
so no `blocknotify` script is needed; `blockRefreshInterval` polling (every
fifth of the block time unless set) is the fallback. When the daemon refuses
or drops the P2P connection (a restart, full connection slots), the pool
tries again every 30 seconds (`p2p.retryMs`) and logs the first failure only.

Operator commands go through the password-gated admin API (also behind the
`/admin` page); the password is `website.adminCenter.password`:

```
POST /api/admin/reloadpool   { "password": "...", "coin": "bitcoin" }
POST /api/admin/coinswitch   { "password": "...", "coin": "bitcoin", "algorithm": "sha256" }
POST /api/admin/announcement { "password": "...", "announcement": "..." }
```

## Run

```bash
npm run check:config   # every JSON file parses
npm start              # = node src/init.ts
```

The master process reads the configs, forks the stratum workers (one per
core by default), the website, the payment processor and the CLI listener,
and logs each pool's startup: detected network and reward type,
`ASICBoost Enabled`, pool address, block height, and
`Stratum Pool Server Started for <coin>` once the first job exists.

For production, run it under a process manager so it restarts and logs:

```bash
npm i -g pm2
pm2 start npm --name namp -- start
pm2 save && pm2 startup       # restart on boot
pm2 logs namp                 # the portal's log
```

A systemd unit works the same way (`ExecStart=/usr/bin/npm start`,
`WorkingDirectory=/path/to/namp`, `Restart=always`). Put nginx in front of
the website ([reverse-proxy.md](reverse-proxy.md)) and read
[security.md](security.md) before opening the ports to the internet.

### When Redis is unreachable

Shares and found blocks are recorded in Redis, so a pool takes miners only
while Redis takes writes. Every stratum worker writes a small key
(`<coin>:writeCheck`) every 5 seconds. When none has succeeded for 30
seconds, the log says `Redis (<host>:<port>) has taken no write for 30 s:
miners are turned away until it does`, and every port of that pool (Stratum
V1 and V2, getwork, Ethash) turns miners away: the connected ones are
dropped, so their mining software moves on to its other pools. The pool
takes miners again by itself once a write succeeds (`Redis takes writes
again`). At startup a pool also waits for the first write. A shorter outage,
such as a Redis restart, drops no one: the writes made meanwhile wait in
memory and go out on reconnect.

A block found while Redis is away is written to `unrecorded-blocks/` in the
working directory before it goes to Redis, and the file is deleted once
Redis has it. Files left there by a restart are recorded as soon as Redis
takes writes (`Block <height> recorded from …`); such a block closes the round
as it stands in Redis at that moment, like a block found then. A mark in
Redis (`<coin>:recordedBlock:<hash>`, kept for 7 days) keeps a block from
being recorded twice. A file that stays in the directory is a block nobody
has been credited for yet: check the log and the pool's Redis address, and
keep the directory when moving or reinstalling a pool.

### When the answer to a payment is lost

A payment run sends all payments in one `sendmany`. Just before it asks the
daemon for that, it writes the payment, and all that the books get for it, to
`<coin>:paymentSending` in Redis. The books take it once, when the daemon has
named the transaction, and the key goes with that. So nobody is paid twice and
no payment is missing in the books, also when the daemon stops, the connection
breaks, Redis is away or namp is killed in the middle of it. Start again what
has stopped; the rest is done by itself:

- The next payment run, also the one of a new payment process, finds the key and
  looks into the wallet (`listsinceblock`). A transaction there that pays the
  same to the same addresses, and that the books do not have, is the payment:
  the books take it, and payments go on.
- When the wallet does not have it, nothing is paid until the chain is 100
  blocks further (`Nobody knows yet whether the last payment was sent`). Then it
  was not sent, and it is made again.
- While Redis is away after a payment, the payment process asks it every second
  to take the books.

Miners go on all the time. Some things need you:

- **The log asks what became of the payment.** It says `Only the wallet of …
knows` when the pool has another payment daemon now: make the old one the
  payment daemon again if you can. It says `… is not in the books, and pays a
part of it, or more` when the wallet has a transaction that is like the
  payment, but not the same. Nothing is paid until it is clear. The key has the
  `amounts` of the payment, and the `height` of the chain at that time. Look in
  an explorer for a transaction that pays them and that `<coin>:payments` does
  not have (earlier payments may have paid the same), also among those that are
  in no block yet. When there is one, write its `txid` into the key, and the next
  run puts the payment in the books:

    ```bash
    redis-cli EVAL 'return redis.call("SET", KEYS[1], (redis.call("GET", KEYS[1]):gsub([["txid":"[^"]*"]], [["txid":"]] .. ARGV[1] .. [["]])))' 1 <coin>:paymentSending <txid>
    ```

    When there is still none once the chain is 100 blocks past that `height`,
    `DEL <coin>:paymentSending`, and the payment is made again. Right before you
    change the key, `GET` it once more: when the payment has been settled
    meanwhile, it has the next one, or is gone.

- **You go back to an older version.** It does not know the key, and makes the
  payment again. Once no payment process runs, `EXISTS <coin>:paymentSending`
  must say 0; otherwise start this version again until it does.

- **Redis goes back in time**: it starts with an older copy of its data, or its
  host crashes before the last writes are on the disk (`appendonly yes` keeps
  that to about a second). What was paid since then would be paid again. Before
  namp starts with such data, set `paymentProcessing.enabled` to `false`, compare
  `<coin>:payments` with the wallet (`listtransactions`), and put what is missing
  in the books by hand. Leave out the payment in `<coin>:paymentSending`, if there
  is one: the first run takes care of it.

By hand, a payment gets into the books between `MULTI` and `EXEC`: for each
address, with what it was paid,

```
HINCRBYFLOAT <coin>:balances <address> -<paid>
HINCRBYFLOAT <coin>:payouts <address> <paid>
HINCRBYFLOAT <coin>:stats totalPaid <paid>
```

and once, with all that was paid (`<time>` is in milliseconds),

```
ZADD <coin>:payments <time> '{"time":<time>,"txid":"<txid>","paid":<all>}'
```

A balance may go below 0: that is a debt, set off against what the address has
earned in the blocks that are still in `<coin>:blocksPending`, and what it will
earn. A payment that the books have and that pays nothing (`confirmations` below
0 in `gettransaction`, and none that pays the same in its place) comes out of
them with the same commands, each sign the other way round, and with
`ZREM <coin>:payments '<its record>'` in place of the `ZADD`.

Ethash pools: see [ethash.md](ethash.md#block-maturity-and-payouts).

### When a payment does not go out

The daemon names the transaction of a payment as soon as its wallet has made it.
When the node refuses it right after that, only the daemon's own log says so
(`cannot be broadcast immediately`): the books have the payment, and the miners
never get it. Two reasons are a fee above `-maxtxfee`, and change of too many
payments that are in no block yet. The same can happen when the daemon is killed
before another node has the payment.

So each payment run ends with a look for payments that the books have, and
neither a block nor the daemon's mempool. The daemon gets the same transaction
once more, with any fee up to 1 % of what it pays, and the log says `Sent a
payment again that had not gone out`. Nobody is paid twice: it has the same
`txid` and spends the same coins.

While it is still refused, each run logs `The payment … is in the books, but has
not gone out` and the reason:

- **`too-long-mempool-chain`, `too-large-cluster`, or `non-final` while the daemon
  catches up**: nothing to do. It goes out after the next blocks.
- **`its fee of … is more than 1 % of the …`**: send it yourself if that fee is
  all right (daemons before 0.19 take `true` in place of the `0`):

    ```bash
    <coin>-cli sendrawtransaction "$(<coin>-cli gettransaction <txid> | jq -r .hex)" 0
    ```

- **`bad-txns-inputs-missingorspent`, `Missing inputs`**: it spends the change of a
  transaction that has not gone out either, and that the books do not have: one
  that you sent by hand, for example. Send that one with the command above, and
  the payment follows in the next run.
- **`the daemon does not show it`**: an old daemon, whose `gettransaction` has no
  `hex`. Its wallet sends it again by itself, within about half an hour.

A payment that the wallet has abandoned is left alone. So before you pay those
miners in another way, run `<coin>-cli abandontransaction <txid>`, and pay them
when `gettransaction <txid>` still says `"abandoned": true` a minute later. Newer
daemons (seen with 31.1) also abandon a payment by themselves when they were
killed right after it. After such a crash, look for `"abandoned": true` in the
list below, and send a payment of the books with the command above.

The run also finds payments from before namp did this. Look for them before you
upgrade from 1.2.0 or older: they are the `send` entries with 0 `confirmations`
in `listsinceblock <hash of the last block>` that `getrawmempool` does not have.

### Redis with a standby (Sentinel)

With a replica on a second host and
[Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/)
watching both, a pool follows the master when Sentinel moves it. Give
`redis` (the portal's or a pool's) a `sentinel` block; `host` and `port` are
then ignored:

```jsonc
"redis": {
    "host": "203.0.113.5", "port": 6379,     // ignored with "sentinel"
    "sentinel": {
        "name": "redis-6379",                 // as in `sentinel monitor <name> …`
        "nodes": [
            { "host": "203.0.113.5", "port": 26379 },
            { "host": "203.0.113.6", "port": 26379 }
        ],
        "addressMap": { "10.0.0.5": "203.0.113.5", "10.0.0.6": "203.0.113.6" }
    }
}
```

- The pool asks the listed Sentinels for the master, connects to it, and
  moves to the new master as soon as Sentinel announces a switch
  (`switch-master`). A command that meets the old master after the switch
  (`READONLY`, or a dropped connection) is sent again to the new one.
- `addressMap`: Sentinel answers with the addresses the Redis hosts use among
  themselves. When those are private, map each to one the pool host can
  reach (the port is kept); an address not in the map is used as reported.
- `password` stays the Redis password; `sentinel.password` is the Sentinels'
  own (`requirepass` in `sentinel.conf`), if they have one.
- Each pool host must reach the Sentinels and both Redis hosts: after a
  failover the master is on the other one. Firewall the Sentinel port like
  Redis itself; whoever reaches it can move the master.
- A failover needs a majority of all Sentinels, so run three, on three
  hosts; listing two of them here is enough.
- Logs name the master `Sentinel master <name>` instead of `<host>:<port>`.
  When no Sentinel answers at startup, the pool asks again every 5 seconds
  and takes no miners meanwhile (see above).
- A failover can lose the writes of its last moment that had not reached the
  replica yet. So with `redis.sentinel` the pool sends a payment only after
  a replica has confirmed `<coin>:paymentSending`, the note of that payment:
  it asks Redis for up to 5 seconds, and goes on when the Redis that showed
  the note says, still as the master and still with the note, that a replica
  has confirmed as much as it had written by then (every answer names the
  Redis that gave it). When the pool cannot make sure of this (no replica
  confirms it in time, another Redis answers meanwhile, or the note is
  gone), it sends nothing in that run, tries to remove its own note, and
  logs why. This keeps the note of a payment that was sent through a
  failover to the replica that confirmed it. It does not help when both
  copies are lost, or when a replica is set back after it has confirmed.
  With more than one replica the pool goes on when one of them has
  confirmed, and Sentinel may promote another one that has not: the pool is
  made for one replica.
- So **a pool with `redis.sentinel` starts no payment while no replica is
  connected** (mining and the books go on): after a failover, until the old
  master is back as a replica. The payments go on by themselves then. There
  is no switch to pay without a replica: bring one back. (A pool without
  `redis.sentinel` waits for nothing, but does not follow a failover
  either: that is for a Redis that runs without Sentinel.)
- Run drills (`SENTINEL FAILOVER <name>`) at a quiet time all the same.

## Docker

```bash
docker compose up --build
```

[`docker-compose.yml`](../docker-compose.yml) runs the portal with a Redis
service and mounts your `config.json`, `pool_configs/` and `coins/` into the
container; without a `config.json` the image falls back to
`config_example.json`. Redis is reached through `REDIS_HOST` / `REDIS_PORT`
(set by the compose file), so nothing in the config changes between bare
metal and Docker. Coin daemons are not included: point each pool's
`daemons` at a node the container can reach (`host.docker.internal`,
another container, an external host) and publish the stratum ports in the
compose `ports:` list. The image compiles the addon and the web UI itself
(host build output is excluded), and its healthcheck probes `/api/health`.

## JSON API and monitoring

Besides the stats endpoints under `/api` the portal serves:

- `GET /api/config` — what the web UI needs: stratum host, switching ports,
  per-pool coin / ports / explorer / `miningTools`, and `branding`.
- `GET /api/prices` — latest prices from the price feed.
- `GET /api/announcement` — the home-page banner (set via the admin API).
- `GET /api/metrics` — Prometheus exposition format: pool and algorithm
  hashrate, shares, blocks, network stats, prices, wallet balances.
- `GET /api/health` — readiness probe: `200` ok, `503` degraded (used by
  the Docker healthcheck). `payments` has, for each coin, the unix time its
  payment run last came to its end, whether or not anybody was to be paid. A
  run does not count when it failed, was short of funds, or has left a payment
  that did not go out. When the time falls some intervals behind, look at the
  log: payments stand still.

## Branding

`website.branding` in `config.json` rebrands the site without code changes;
every field is optional and `config_example.json` documents each one
inline:

- `siteName`, `logo` (header), `favicon` — paths or absolute CDN URLs.
- `tagline` and `navLinks[]` — extra header links; a link with `children[]`
  becomes a dropdown.
- `showTabStats` — the per-pool comparison page; auto-hidden for a single
  coin unless forced.
- `home` — hero logo, heading (`title` wins over the `{{coin}}` template),
  payout facts, `highlights[]` badges, `sections[]` of operator HTML, and
  `servers[]` location cards with live in-browser ping.
- `analytics` — a GA4 id and/or arbitrary `scripts[]` for `<head>`.

The UI is translated into 20 languages; only the values above are
operator-supplied. The web UI is responsive down to 320 px and follows the
OS light/dark preference with a header toggle.

## Upgrading

```bash
git pull
npm install            # rebuilds the addon when native/ changed
npm run build          # rebuild the web UI
npm run check:config
pm2 restart namp       # or your process manager's equivalent
```

Compare `config.json` and your pool configs with the shipped examples after
each release: new keys are additive with safe defaults, but renamed or
removed ones are listed in the release notes. Ethash pools created before
1.1.0 have a one-time ledger migration described in
[ethash.md](ethash.md#upgrading-from-a-pre-110-ledger).
