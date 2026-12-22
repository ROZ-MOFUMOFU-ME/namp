# Changelog

Releases are tagged `vX.Y.Z` on `main`; the GitHub release carries the
generated commit list, this file the summary.

## Unreleased

- Ethash pools speak EthereumStratum/1.0.0 too, the dialect of NiceHash
  (`--ethstratum ETHV1` in lolMiner, `stratum2+tcp` in T-Rex and ethminer).
  Each connection has an extranonce, as in the Bitcoin stratum, and with it
  the difficulty of its port and `varDiff`. **Miners that speak eth-proxy,
  the default of most, now all have the lowest `diff` of the pool's ports,
  without `varDiff`**: they go on mining with the settings they have, and a
  rig that is too fast for that difficulty takes the other dialect. Give
  every server of a pool the same `ports`. See
  [docs/ethash.md](docs/ethash.md#miner-setup).
- The flood limit of an Ethash connection (600 messages in ten seconds) counts
  the messages. It counted the pieces that they came in, however many were in
  one.
- An Ethash rig has its name once. lolMiner's was doubled with eth-proxy
  (`<wallet>.<rig>.<rig>`), for lolMiner sends it in two places.
- The miner page shows the difficulty of a worker as it is. It was multiplied
  by 8192, which is right for Equihash only.
- With `redis.sentinel`, a payment is sent only after a replica of Redis
  has confirmed its note. Redis tells its replica a moment later what it
  wrote; a failover in that moment left the new master without
  `<coin>:paymentSending`, and a payment whose answer was lost as well would
  have been made again. After it has written the note, a payment process now
  asks Redis, for up to 5 seconds, which process it is, whether it is the
  master, how much it has written and how much of that a replica has
  confirmed, in one answer together with the note. It goes on when the Redis
  that showed the note says, still as the master and still with the note,
  that a replica has confirmed that much. If not, it sends nothing in that
  run, tries to remove its own note and logs why. **While no replica is
  connected, no payment starts** (see the guide, "Redis with a standby").
  Without `redis.sentinel` a payment starts as before, as soon as its note
  is written.
- Two blocks of one height no longer lose a round (`prop`, `pplnt`). Two
  miners can solve a height at nearly the same moment; each block renamed
  `<coin>:shares:roundCurrent` to `<coin>:shares:round<height>`, so the
  second one replaced the round that the first one had closed, and whoever
  found it got nearly all of the reward. The first round stays now, and the
  shares since then count for the next one. `pplns` was not affected (it
  pays by its window).
- When neither of two blocks of one height is on the chain, their shares go
  back to the current round, as with any orphan. They were lost.
- One name that is no address no longer holds up the payments of everyone.
  The daemon refuses a whole `sendmany` for one such name, or for one
  address in two spellings, and the pool sent the same one again in every
  run. After such a refusal it now asks the daemon about every address
  (`validateaddress`), keeps the balance of a name that is none, counts the
  spellings of one address as one and pays the rest. With a debt in the books
  (a payment that was booked by hand) it asks before the first try, so that
  the debt counts against every spelling of its address.
- When less is paid because the fee does not fit in, whoever is then below
  the minimum keeps the whole reward. A part of it was lost.
- A share is booked for a name that has logged in on its connection.
  `mining.submit` carries a name that nobody had checked. With one login the
  share is its own, whatever name it carries; with several, as a proxy has
  them, one with another name is answered with `unauthorized worker`. A name
  that is refused no longer stops the others of its connection, and a
  connection may log in with up to 1000 names. A share that comes before the
  answer to its login brings no ban.
- After a change of difficulty the one before it counts for 60 seconds,
  from the first job after the change. It had no end, and a miner that did
  not take up the new difficulty got more than its work.
- `GET /api/health` has `payments`: for each coin, when its payment run last
  came to its end with nothing wrong. A monitor can tell by it that payments
  stand still.
- A message that the CLI port cannot read is answered with `failed: ...`. It
  ended the master, and the pool with it.
- Smaller fixes: a ban lasts as long as `banning.time` says (it ended at the
  next purge); vardiff adjusts by the last shares also when
  `retargetTime / targetTime * 4` is no whole number; the web process ends,
  and is started again, when it cannot have its port; `coinswitch` moves the
  miners of the auto-switch ports; a request to the getwork port ends after
  10,000 characters.
- `blockRefreshInterval` polls again. Since 0.3.0 the pool asked the
  daemon for a block template once at start and never again, so a pool
  heard of a new block only over P2P, from `blocknotify`, or when
  `jobRebroadcastTimeout` fired. A daemon on another host (no
  `blocknotify`) whose connection slots are full (it drops the pool's P2P
  peer) left the miners on the old block until the timeout: 55 seconds on
  a coin with 5-second blocks. The pool now calls `getblocktemplate` every
  `blockRefreshInterval` milliseconds, one call at a time, and `stop()`
  ends the polling. Check the interval in `defaultPoolConfigs` and in each
  pool before upgrading: a value that never took effect (such as 50) now
  does, as one call per interval to each pool's daemon from every fork.
  Left out, the interval now follows the block time (next entry).
- namp works out what a pool config used to spell out about the chain. At
  start, before it forks anything, the master asks each pool's first daemon
  for the block time (the average spacing of its last 1,000 blocks), for
  the methods it lacks (the `getInfo` / `noNetworkInfo` /
  `noGetnetworkhashps` flags: "Method not found" for `getblockchaininfo`,
  `getnetworkinfo`, `getnetworkhashps`) and for the P2P port it listens on.
  `p2p.host` becomes that daemon's host and `blockRefreshInterval` a fifth
  of the block time, 1 to 5 seconds (Ethash pools keep polling
  `eth_getWork` every 500 ms). A value written in a config still wins;
  `"auto"`, or no value, asks for this, and the master logs what it
  settled on. PoS/PoW chains are not measured, because their PoS blocks
  would shorten the block time: they keep `blockTime` as their PoW
  spacing. The examples drop the three flags and comment out `blockTime`,
  `blockRefreshInterval` and the P2P host and port. An interval under
  250 ms is logged as a warning.
- A daemon restart no longer leaves a pool on the old block. When the
  daemon refused the pool's P2P connection (it was restarting), the pool
  gave P2P up until the pool itself restarted; and a rebroadcast that got
  an error from `getblocktemplate` (a daemon still loading its block
  index) ended the rebroadcasts until the next job went out. Without
  polling (first entry), such a pool kept its miners on the old block
  until it restarted. The pool now tries P2P again every 30 seconds
  (`p2p.retryMs`) and reports only the first failure of a run, and a
  rebroadcast without a template waits `jobRebroadcastTimeout` and tries
  again. A connection closed before the handshake is no longer blamed on
  the magic alone: a full or starting daemon does the same.
- Several daemons in `daemons` back each other up. The first one that is of
  use does the work and the others stand by. Every stratum worker looks at all
  of them every 5 seconds and moves to the first good one in the list, with
  its miners connected, after three bad looks in a row: no answer within 5
  seconds, no block template, another coin's daemon or genesis block, more
  than 5 blocks behind the furthest that any of them has been on the pool's
  chain, or still without a block that another one had at the look before. The
  job then comes from the new one, also when that one is a little behind the
  old one. One further up in the list takes over again once it was good for 10
  minutes. Two daemons used to be worse than one: the pool started only when
  both answered, took templates from both at once, kept its P2P connection to
  the first, and did not record a block that one of them took while the other
  was down or refused it. A found block still goes to all of them, and one
  that has it is now enough, also on a side branch (one that refused it has to
  have it on its main chain), also when its answer to `submitblock` was lost,
  or when it hangs and takes the block up to 10 minutes later. When none has
  it the log says so, and the share counts. Any other request to one of
  several daemons is given up after 30 seconds. Ethash pools do the same with
  `eth_getWork`, and leave out a node whose blocks pay another address than
  the pool's or that has another `eth_chainId`; a node without work gets the
  pool's address and `miner_start(0)` when its `miner` API is open, also one
  that stands by. With one daemon the same requests go out as before, and wait
  for their answers as long as before. See
  [Several daemons](docs/guide.md#several-daemons).
- A daemon that gives an empty block template, stops between two questions
  while the pool waits for it to catch up, or has a port in the config that
  does not exist no longer ends the pool process. The log says what is wrong.
- A pending block is given up only when the wallet's daemon is 100 blocks
  past it and has another block at its height. A daemon that had just
  restarted, was behind or followed a side branch for a while does not know
  a good block, and one payment run at that moment moved it to
  `<coin>:blocksKicked`: its reward stayed in the pool wallet, credited to
  nobody. Such a block now stays pending, also when two entries of one height
  are compared; if the chain has the block but the wallet does not know its
  reward, the log says so.
- Payments go on after their daemon has failed. When it was away or still
  loading at the pool's start, was stopped while a payment run waited for its
  answer, or gave an error while a run read the wallet's balance
  (`listunspent`) or compared two blocks of one height, there were no
  payments until the pool was restarted. The setup is now tried again every
  minute, and a run that fails ends, so that the next one comes. For that a
  request now ends with an error also when the answer breaks off, is not JSON
  (a daemon that shuts down says `503` in HTML) or refuses the login; it used
  to end with nothing at all.
- No payment is made twice, or is missing in the books, when the daemon, Redis or
  the payment process fails in the middle of it. When the answer to `sendmany`
  (Ethash: `eth_sendTransaction`) was lost, the next run paid the same balances a
  second time, and when Redis failed right after a payment, or namp was killed,
  the books missed it. A run now writes the payment to `<coin>:paymentSending`
  before it asks the daemon, and the books take it once. The next run, also the
  one of a new payment process, first finds out what became of it, and payments
  go on by themselves. `<coin>_finalRedisCommands.txt` is no longer written. What
  to look at before you go back to an older version, or change the payment daemon:
  [When the answer to a payment is lost](docs/guide.md#when-the-answer-to-a-payment-is-lost).
- A payment that the node refuses goes out later. The daemon names a transaction
  as soon as its wallet has made it. When the node refused it right after that (a
  fee above `-maxtxfee`, change of too many payments without a block), only the
  daemon's log said so: the books had the payment, and the miners never got it.
  Each payment run now ends with a look for such payments, also old ones, and
  gives the daemon the same transaction again, with any fee up to 1 % of what it
  pays. If you have paid one of them in another way since then, run
  `abandontransaction <txid>` before you upgrade. See
  [When a payment does not go out](docs/guide.md#when-a-payment-does-not-go-out).
- A PPLNS pool with many blocks waiting pays again. Each payment run read the
  whole share log of every block that waits, up to 100,000 shares each, in one
  reply. With 28 blocks these were 143 MB; on a slow line to Redis, a
  `client-output-buffer-limit` for normal clients (such as `256mb 64mb 60`) cut
  the connection off before the end, again and again. After 17 times (with
  Sentinel; at once without) the run split the blocks by the shares of their
  rounds instead. A run now reads a log only as far as the window goes, 2,000
  shares at a time, and pays nothing while Redis does not give the logs out.
  Ethash pools read them in the same way.
- An entry below 0 in `<coin>:balances` is a debt: it counts against the other
  entries of the same address, which is paid only what it earns beyond it.
  That is how the guide books a payment that went out but is in no books.
  Before, the Bitcoin-type payments could drop it (the entry that came next
  replaced it in the sum) and the Ethash ones left it out.
- Ethash: a payout is signed before it is sent (`eth_signTransaction`, then
  `eth_sendRawTransaction`), so that the same one can be sent again and gets into
  the chain once; the node must have both methods. Its books took several
  commands, and when Redis failed between two of them, the next run paid the
  rest of the balance again; now they are written all at once. Each payment run
  ends with `Finished interval` in the log, as on the other pools. A wallet that
  its rigs spell in two ways (`0xAbC…`, `0xabc…`) is paid as one, and a balance
  that is no number is refused, not paid in every run.
- Ethash: two blocks of one height are both credited. A block and the uncles
  that the pool has at its height share one round; the first one settled took
  the round's shares with it, and the reward of every other one (less the pool
  fee) was credited to nobody and stayed in the pool's wallet. The same when
  one of them was an orphan and its round went back first. A height is now
  settled as a whole, once all of its blocks are decided, and written to Redis
  in one `MULTI`. A block without any shares on record is credited to its
  finder, and the log says so. To see whether a pool has had such blocks: the
  heights with a block in `<coin>:blocksConfirmed` and another one there or in
  `<coin>:blocksKicked`. And a node that cannot answer while an uncle is looked
  up makes the height wait: until now the uncle was taken for an orphan.
- With several daemons, a block that a daemon calls `duplicate` (it has it
  already, from another daemon over P2P) is looked up with `getblock`, like an
  `inconclusive` one, and no longer dropped as rejected. With one daemon it is
  still a rejection, as before.
- A found block no longer holds up the miners of its pool process. The
  process waited until the disk had the block's file in `unrecorded-blocks/`;
  while a disk was busy, that took up to 14 seconds in a test, with no
  answer to a share and no new job. The file is written at once as before
  and reaches the disk in the background; the log says so if it does not, and
  names a file that a power cut left half written.
- An Ethash miner whose share solves a block is answered at once. The answer
  waited for the node's answer to `eth_submitWork`, so that there was none while
  the node hung, and a miner gives up a connection that stays silent.
- The live stats stream (`/api/live_stats`) delivers its updates. The
  website compresses its responses, and the periodic stats pushes were
  written without a flush, so they stayed in the compressor; nginx, seeing
  no bytes for 60 seconds (`proxy_read_timeout`), closed the stream, and
  browsers reconnected every minute with only the first snapshot. Every
  push now flushes, and a comment line every 30 seconds keeps a stream
  open between updates (`website.stats.updateInterval` can be minutes).
- One line from outside no longer stops a pool fork. Requests no real
  miner sends threw inside the stratum socket handler, which ends the fork
  and every miner on it; the master starts a new one two seconds later, so
  one line each time kept a port down. On Bitcoin-type ports: a
  `mining.authorize` with no params, a number for the login or the
  password, or no password at all; a `mining.subscribe` with a number; a
  `mining.suggest_target` with no target or a number; a `mining.submit`
  with fewer than five strings. On Ethash ports: a `null` line, or an
  `eth_submitWork` whose params are not three strings. They now get an
  "invalid params" reply (a miner that sends no password is authorized
  with an empty one), and whatever a handler still cannot take closes only
  the sender's connection, as does anything else in the same packet.
- One hash counts as one share. There were two ways to have it counted
  again. A `mining.submit` was compared with the earlier ones as text, while
  the hash is made from the bytes: the same extranonce2 in another mix of
  upper and lower case, or with other characters that are not hex at its end
  (the conversion stops there, so they change nothing), passed as a new
  share, as often as a miner liked. The three fields must now be hex
  (anything else gets "invalid params") and are compared in lower case;
  Ethash ports compare the nonce and the mix hash by value, whatever the
  case, `0x` or leading zeros. And every fork and every server of a pool
  counted its extranonces up from one of only 32 places, so two forks gave
  out the same ones after about every 30th start, and a hash found for one
  could be submitted to the other as well. They now start at a random place
  in the 32 bits.
- Ethash: a solution counts once for the whole pool, and only if Ethash was
  done for it. There is no extranonce, and nodes that mine to the same
  address usually hand out the same header, so one solution could be
  submitted to every fork and every server of a pool and was credited at
  each. Redis now keeps the solutions counted for a work until an hour after
  the last one (`<coin>:solutions:<header>`), and a share is credited the
  first time its solution comes in. The share and the block are decided
  apart: a block that one server's node refuses and another's accepts is one
  share and one block, whichever comes first, and a second solution of a work
  that already gave a block is no longer dropped with its share. And a share
  that was not a block candidate was checked with keccak alone, so mixes
  invented until that hash cleared the boundary were credited too; every
  share now gets the check against the epoch's cache (about 2 ms a share).
  Upgrade all servers of a pool together: one that still runs the older
  version counts repeats and invented mixes as before.
- A found block is recorded whatever its finder's name holds. Half of a
  surrogate pair (`\ud800`, which JSON can carry) made the script that records
  a block fail, at once and at every retry from `unrecorded-blocks/`.
- KawPow next to an Ethash coin: when both were in the same epoch number and
  the Ethash coin came first, KawPow took over its epoch cache, part of which
  depends on the algorithm, and every hash of that process was wrong.
- Ethereum Classic: the check against the epoch's cache knows its DAG. Since
  block 11,700,000 (ECIP-1099) an epoch lasts 60000 blocks but the DAG's seed
  still changes every 30000; the check took the seed of the epoch's number,
  so it turned down every block an Etchash pool solved ("mix hash does not
  match the DAG"). Run `npm run rebuild:native` when upgrading such a pool:
  with the old addon it would now turn down every share.
- Stats no longer reads the whole share window and the whole pending set
  on every update. The window holds one entry per share (about 150 per
  connection in 10 minutes at a 4-second share target), so its read grew
  with every rig on the pool: about 120 KB per update for 10 connections,
  from the shared Redis to every pool host every 30 seconds. A Lua script
  now sums the window per worker and per miner inside Redis and sends back
  the sums, about 1 KB for the same 10 connections; the sums are the same
  numbers as before. A second script returns the pending blocks with the
  confirmations of those blocks only, capped to the newest 200; the pending
  set normally holds far fewer, so the cap only matters when blocks stop
  maturing, and the pending count still comes from the full set.
- A pool can follow a Redis master that Sentinel moves. With
  `redis.sentinel` (`name`, `nodes`, and optionally `addressMap` and
  `password`) a pool asks Sentinel for the master, moves to the new one on
  a failover, and maps the private addresses Sentinel reports to ones it can
  reach. Without it nothing changes. See
  [Redis with a standby (Sentinel)](docs/guide.md#redis-with-a-standby-sentinel).
- Stats reads only the newest 50 confirmed blocks. `<coin>:blocksConfirmed`
  only grows, and stats read the whole set on every update to show the
  newest 50: megabytes per update for a coin with 100,000 confirmed blocks,
  terabytes a week from a shared Redis to the pool hosts. Both payment
  processors now also file each confirmed block in
  `<coin>:blocksConfirmedRecent`, a sorted set of the newest 50 by height,
  and stats reads only that; the confirmed count still comes from the full
  set. Once per start, stats fills the index from the full set, so blocks
  confirmed by an older version appear after the next restart.
- A pool takes miners only while Redis takes writes. A pool whose Redis had
  stopped answering used to keep mining: node-redis held the share and block
  writes in memory for a reconnect that never came, a restart dropped them,
  and the coins of the blocks found meanwhile stayed in the pool wallet,
  credited to nobody. Now every port (Stratum V1 and V2, getwork, Ethash)
  turns miners away once Redis has taken no write for 30 seconds, until it
  takes one again; a found block is written to `unrecorded-blocks/` before
  Redis, recorded from there after a restart, and never recorded twice. See
  [When Redis is unreachable](docs/guide.md#when-redis-is-unreachable).
- The home and statistics pages fit a phone. A stratum address in the
  operator's HTML, the daemon's version, a block finder and the legend of
  the finders chart (both are miner addresses) did not break, and made the
  whole page wider than the screen; the chart's circle had a fixed size and
  lay over the legend. Below 360 pixels the two charts at the top of the
  statistics page stuck out too. An address in `<code>` breaks after
  `stratum+tcp://`.
- A coin that is taken out of `priceFeed.coins` (or out of the pools)
  leaves the prices at the next update. Its last price used to stay in
  Redis, and on the statistics page, for good.
- Getting Started shows a stratum port with TLS as `stratum+tcps://`. It
  said `stratum+tcp://`, with which a miner connects in plaintext and is
  cut off.
- The web UI's "Pool wallet balance" label is translated in the 14
  languages that showed it in English, and the menu button's label exists
  in all 20. A test keeps the table complete: same keys and placeholders
  in every language, and every key the UI asks for.
- Taproot (`bc1p…`) pool and fee addresses work. bitcoinjs-lib had no ECC
  backend, so turning one into an output script threw at startup; the
  in-tree secp256k1 now provides it. Address-to-script conversion has
  known-answer tests against an independent decoder.
- Dependencies refreshed. body-parser 2.4.0 closes GHSA-27r3-jxmh-p828, a
  denial of service through trailing bytes after a compressed request body
  (the website parses every request body with it). i18next 27,
  react-i18next 18 and @exodus/bitcoinjs-lib-zcash 1.0 are new majors. npm
  no longer needs the `legacy-peer-deps` setting, so `.npmrc` is gone.
- The example config takes a stats snapshot every 30 seconds instead of
  every 5 minutes. Pools set up from it showed numbers up to 5 minutes
  old, although an update has been cheap since stats reads only the newest
  blocks. A config of your own keeps its `website.stats.updateInterval`.
- The web UI footer said NAMP is licensed under the MIT License (wording
  inherited from the NOMP-era portal). It now names the GNU GPL v2.0 and
  links to the repository's `LICENSE`.

## 1.2.0 — 2026-10-24

### Stratum V2

- A Stratum V2 server (`src/sv2/`) for the Bitcoin-family pool: Noise
  (`Noise_NX_Secp256k1+EllSwift_ChaChaPoly_SHA256`) handshake with a
  certificate signed by the pool's authority key, binary framing, standard
  and extended mining channels, future/active jobs with `SetNewPrevHash`,
  `SetTarget` from varDiff, version rolling, the specification's error
  codes, and the same share validation, banning and authorization as V1.
  Any port marked `sv2: true` is served by it; `npm run sv2:keygen` makes
  the authority key pair; the web UI and `/api/config` publish the
  `stratum2+tcp://host:port/<key>` URL. Job Declaration is declined.
- Cryptography implemented in-tree and verified against the official
  BIP 340 (Schnorr) and BIP 324 (ElligatorSwift) vectors; secret-key
  operations go through OpenSSL.

### Stratum V1

- `mining.configure` answers every requested extension per BIP 310 and
  narrows the version-rolling mask to the bits the miner asked for; a coin
  without `version_mask` now answers `version-rolling: false` instead of
  silence.
- `mining.suggest_difficulty` is honoured within the port's varDiff range
  (never below a fixed port's difficulty) and applied immediately.

### Chains and examples

- Segwit blocks serialize the coinbase with its witness (marker, flag and
  the 32-byte reserved value); Bitcoin mainnet/testnet4 blocks were
  rejected without it.
- Bitcoin Core's `testnet4` and `signet` are recognised as test networks.
- New examples: Bitcoin (mainnet and testnet4, with a Stratum V2 port) and
  Ethereum Classic (Etchash, ECIP-1017 reward schedule). The generic
  samples and the quick start use Bitcoin.

### Codebase

- Every backend module is an ES class (no more `Object.setPrototypeOf`
  constructor functions); `var` is gone and the lint rules enforce it.
- Dependencies refreshed; the last CommonJS test is TypeScript.
- CI tests on Node 22, 24 and 26 with the runner's default GCC; the Docker
  image is Debian 13 and no longer inherits the host's addon build.

### Documentation

- New: `docs/adding-a-coin.md` (coin definition and pool config field by
  field, overt AsicBoost, port sizing for 2026 hardware, miner software,
  regtest/testnet rehearsal), `docs/stratum-v2.md`.
- Rewritten: `docs/guide.md` (operator guide), `docs/stratum.md` (protocol
  reference and programmatic use), `README.md` (documentation index).

## 1.1.0 — 2026-08-03

Ethash-family pools, ten payment schemes, the single-repository layout.
See the GitHub release.

## 1.0.0 — 2026-08-02

First release of the consolidated NAMP (portal, stratum, hashing).
