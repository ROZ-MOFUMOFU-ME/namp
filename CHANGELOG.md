# Changelog

Releases are tagged `vX.Y.Z` on `main`; the GitHub release carries the
generated commit list, this file the summary.

## Unreleased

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
