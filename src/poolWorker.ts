import { createPool } from './pool.ts';
import { createEthashPool } from './ethashPool.ts';
import { isEthashAlgorithm } from './algoProperties.ts';
import { missingEthashNativeExports } from './ethashJobManager.ts';
import { createExtraNonces } from './extraNonces.ts';
import net from 'net';

import { createRedisClient } from './redisUtil.ts';

import ShareProcessor from './shareProcessor.ts';

import type { Logger } from './logUtil.ts';

export default function (this: any, logger: Logger) {
    const _this = this;

    const poolConfigs = JSON.parse(process.env.pools as string);
    const portalConfig = JSON.parse(process.env.portalConfig as string);

    const forkId = process.env.forkId;

    const pools: any = {};

    const proxySwitch: any = {};

    const redisClient = createRedisClient(
        portalConfig.redis,
        function (err: any) {
            logger.error(
                'Pool',
                'Redis',
                'Thread ' + (parseInt(forkId as string) + 1),
                'Redis client had an error: ' + JSON.stringify(err.message)
            );
        }
    );
    //Handle messages from master process sent via IPC
    process.on('message', function (message: any) {
        switch (message.type) {
            case 'banIP':
                for (const p in pools) {
                    if (pools[p].stratumServer)
                        pools[p].stratumServer.addBannedIP(message.ip);
                }
                break;

            case 'blocknotify': {
                const messageCoin = message.coin.toLowerCase();
                const poolTarget = Object.keys(pools).filter(function (p) {
                    return p.toLowerCase() === messageCoin;
                })[0];

                if (poolTarget)
                    pools[poolTarget].processBlockNotify(
                        message.hash,
                        'blocknotify script'
                    );

                break;
            }

            // IPC message for pool switching
            case 'coinswitch': {
                const logSystem = 'Proxy';
                const logComponent = 'Switch';
                const logSubCat = 'Thread ' + (parseInt(forkId as string) + 1);

                const switchName = message.switchName;

                const newCoin = message.coin;

                const algo = poolConfigs[newCoin].coin.algorithm;

                const newPool = pools[newCoin];
                const oldCoin = proxySwitch[switchName].currentPool;
                const oldPool = pools[oldCoin];
                const proxyPorts = Object.keys(proxySwitch[switchName].ports);

                if (newCoin == oldCoin) {
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        'Switch message would have no effect - ignoring ' +
                            newCoin
                    );
                    break;
                }

                logger.debug(
                    logSystem,
                    logComponent,
                    logSubCat,
                    'Proxy message for ' +
                        algo +
                        ' from ' +
                        oldCoin +
                        ' to ' +
                        newCoin
                );

                if (newPool) {
                    oldPool.relinquishMiners(
                        function (miner: any, cback: any) {
                            // relinquish miners that are attached to one of the "Auto-switch" ports and leave the others there.
                            cback(
                                null,
                                proxyPorts.indexOf(
                                    miner.client.socket.localPort.toString()
                                ) !== -1
                            );
                        },
                        function (clients: any) {
                            newPool.attachMiners(clients);
                        }
                    );
                    proxySwitch[switchName].currentPool = newCoin;

                    redisClient
                        .hSet('proxyState', algo, newCoin)
                        .then(function () {
                            logger.debug(
                                logSystem,
                                logComponent,
                                logSubCat,
                                'Last proxy state saved to redis for ' + algo
                            );
                        })
                        .catch(function (error: any) {
                            logger.error(
                                logSystem,
                                logComponent,
                                logSubCat,
                                'Redis error writing proxy config: ' +
                                    JSON.stringify(error.message)
                            );
                        });
                }
                break;
            }
        }
    });

    Object.keys(poolConfigs).forEach(function (coin) {
        const poolOptions = poolConfigs[coin];

        const logSystem = 'Pool';
        const logComponent = coin;
        const logSubCat = 'Thread ' + (parseInt(forkId as string) + 1);

        const handlers: any = {
            auth: function () {},
            share: function () {},
            diff: function () {}
        };

        //Internal share / payment processing (shares are written to Redis).
        const shareProcessor = new (ShareProcessor as any)(logger, poolOptions);

        // Miners are taken only while their shares can be recorded: the pool
        // starts paused until Redis has taken a write, and pauses again
        // whenever Redis stops taking them (see shareProcessor.ts).
        const followRecording = function (pool: any) {
            if (!shareProcessor.isRecording()) pool.pause();
            shareProcessor.onRecordingChange(function (recording: boolean) {
                if (recording) pool.resume();
                else pool.pause();
            });
        };

        handlers.auth = function (
            port: any,
            workerName: any,
            password: any,
            authCallback: any
        ) {
            if (poolOptions.validateWorkerUsername !== true) authCallback(true);
            else {
                pool.daemon.cmd(
                    'validateaddress',
                    [String(workerName).split('.')[0]],
                    function (results: any) {
                        const isValid =
                            results.filter(function (r: any) {
                                if (r.response) return r.response.isvalid;
                                return false;
                            }).length > 0;
                        authCallback(isValid);
                    }
                );
            }
        };

        handlers.share = function (
            isValidShare: any,
            isValidBlock: any,
            data: any
        ) {
            shareProcessor.handleShare(isValidShare, isValidBlock, data);
        };

        const authorizeFN = function (
            ip: any,
            port: any,
            workerName: any,
            password: any,
            callback: any
        ) {
            handlers.auth(
                port,
                workerName,
                password,
                function (authorized: any) {
                    const authString = authorized
                        ? 'Authorized'
                        : 'Unauthorized ';

                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        authString +
                            ' ' +
                            workerName +
                            ':' +
                            password +
                            ' [' +
                            ip +
                            ']'
                    );
                    callback({
                        error: null,
                        authorized: authorized,
                        disconnect: false
                    });
                }
            );
        };

        // Ethash-family coins run on their own pool: no coinbase, no merkle
        // tree and a different stratum dialect, so none of the Bitcoin-style
        // job pipeline applies to them.
        if (isEthashAlgorithm(poolOptions.coin.algorithm)) {
            // A stale native addon (pulled JS, unrebuilt .node) used to crash
            // the fork on the first share and put the master into a respawn
            // loop. Say what to run instead.
            const missingExports = missingEthashNativeExports();
            if (missingExports.length) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    `The native addon is missing ${missingExports.join(', ')} — ` +
                        'it was built before this code. Run `npm run rebuild:native` ' +
                        'and restart; this pool stays disabled until then.'
                );
                return;
            }
            // Ethash miners log in with an 0x wallet address, and the
            // Bitcoin-style authorize path would call validateaddress on a
            // daemon that has no such RPC (and through a `pool` this branch
            // never creates). Validate the address shape instead.
            const ethashAuthorize = function (
                ip: any,
                port: any,
                login: string,
                _worker: any,
                callback: any
            ) {
                const wallet = String(login || '').split('.')[0];
                const authorized =
                    poolOptions.validateWorkerUsername !== true ||
                    /^0x[0-9a-fA-F]{40}$/.test(wallet);
                logger[authorized ? 'debug' : 'warning'](
                    logSystem,
                    logComponent,
                    logSubCat,
                    `${authorized ? 'Authorized' : 'Unauthorized'} ${login} [${ip}]`
                );
                callback({ error: null, authorized, disconnect: false });
            };

            const ethashPool: any = createEthashPool(
                poolOptions,
                ethashAuthorize,
                createExtraNonces(
                    shareProcessor.connection,
                    poolOptions.coin.name
                )
            );
            followRecording(ethashPool);
            ethashPool.on('log', function (severity: string, text: string) {
                (logger as any)[severity](
                    logSystem,
                    logComponent,
                    logSubCat,
                    text
                );
            });
            ethashPool.on('share', function (data: any, accepted: any) {
                const isValidShare = !data.error;
                if (isValidShare) {
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Share accepted at diff ${data.difficulty}/${
                            typeof data.shareDiff === 'number'
                                ? data.shareDiff.toFixed(3)
                                : '—'
                        } by ${data.worker} [${data.ip}]${
                            data.isStale ? ' (stale work)' : ''
                        }`
                    );
                } else {
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        `Share rejected (${data.error}) from ${
                            data.worker || 'unauthorized'
                        } [${data.ip}]`
                    );
                }
                // A candidate only counts as a block once the daemon accepted
                // it; shareProcessor records the round on that basis.
                const isValidBlock =
                    data.isBlockCandidate === true && accepted === true;
                if (data.worker)
                    data.worker = String(data.worker).replace(/:/g, '-');
                shareProcessor.handleShare(isValidShare, isValidBlock, {
                    ...data,
                    // Ethash pays the coinbase to the daemon's etherbase, so
                    // there is no per-block reward figure to record here. The
                    // pending entry's txHash slot carries the NONCE: that is
                    // how the payment processor later matches the on-chain
                    // block (or uncle) back to this candidate.
                    blockHash: data.isBlockCandidate
                        ? data.headerHash
                        : undefined,
                    txHash: data.isBlockCandidate ? data.nonce : undefined,
                    height: data.height,
                    difficulty: data.difficulty
                });
            });
            // The network-stats card (height, difficulty, hashrate, peers,
            // daemon version) is fed from <coin>:stats by the payment
            // processor on Bitcoin coins; an Ethash pool feeds it here so the
            // UI works with payments disabled too. One writer is enough.
            if ((process.env.forkId || '0') === '0') {
                const rpc = (method: string, params: any[]) =>
                    new Promise<any>(function (resolve) {
                        ethashPool.daemon.cmd(
                            method,
                            params,
                            (r: any) => resolve(r.error ? null : r.response),
                            true
                        );
                    });
                const cacheEthashNetworkStats = async function () {
                    const [blockNumber, latest, peers, version] =
                        await Promise.all([
                            rpc('eth_blockNumber', []),
                            rpc('eth_getBlockByNumber', ['latest', false]),
                            rpc('net_peerCount', []),
                            rpc('web3_clientVersion', [])
                        ]);
                    const stats: Record<string, string | number> = {};
                    if (blockNumber) {
                        stats.networkBlocks = parseInt(blockNumber, 16);
                    }
                    if (latest && latest.difficulty) {
                        const difficulty = parseInt(latest.difficulty, 16);
                        stats.networkDiff = difficulty;
                        // Ethash difficulty already counts hashes per block.
                        stats.networkHash =
                            difficulty / (poolOptions.coin.blockTime || 13);
                    }
                    if (peers) stats.networkConnections = parseInt(peers, 16);
                    if (version) stats.networkVersion = version;
                    if (Object.keys(stats).length) {
                        await shareProcessor.connection
                            .hSet(`${poolOptions.coin.name}:stats`, stats)
                            .catch(() => {});
                    }
                };
                cacheEthashNetworkStats();
                setInterval(cacheEthashNetworkStats, 58000);
            }

            ethashPool.start();
            pools[poolOptions.coin.name] = ethashPool;
            return;
        }

        // createPool takes (options, authorizeFn); a stray third argument
        // used to vanish behind an any-cast.
        const pool = createPool(poolOptions, authorizeFN);
        followRecording(pool);
        pool.on(
            'share',
            function (isValidShare: any, isValidBlock: any, data: any) {
                if (data.worker != undefined)
                    data.worker = data.worker.replace(/:/g, '-');

                const shareData = JSON.stringify(data);

                if (data.blockHash && !isValidBlock)
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        'We thought a block was found but it was rejected by the daemon, share data: ' +
                            shareData
                    );
                else if (isValidBlock)
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        'Block found: ' + data.blockHash + ' by ' + data.worker
                    );

                if (isValidShare) {
                    if (data.shareDiff > 1000000000) {
                        logger.debug(
                            logSystem,
                            logComponent,
                            logSubCat,
                            'Share was found with diff higher than 1.000.000.000!'
                        );
                    }
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        'Share accepted at diff ' +
                            data.difficulty +
                            '/' +
                            data.shareDiff +
                            ' by ' +
                            data.worker +
                            ' [' +
                            data.ip +
                            ']'
                    );
                } else if (!isValidShare) {
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        'Share rejected: ' + shareData
                    );
                }

                // handle the share
                handlers.share(isValidShare, isValidBlock, data);

                // send to master for pplnt time tracking — only the pplnt payment mode
                // uses per-worker share times, so skip the IPC + Redis writes + logs for
                // every other mode (prop/solo/pps/...).
                if (
                    poolOptions.paymentProcessing &&
                    poolOptions.paymentProcessing.paymentMode === 'pplnt'
                ) {
                    process.send!({
                        type: 'shareTrack',
                        thread: parseInt(forkId as string) + 1,
                        coin: poolOptions.coin.name,
                        isValidShare: isValidShare,
                        isValidBlock: isValidBlock,
                        data: data
                    });
                }
            }
        )
            .on('difficultyUpdate', function (workerName: any, diff: any) {
                logger.debug(
                    logSystem,
                    logComponent,
                    logSubCat,
                    'Difficulty update to diff ' +
                        diff +
                        ' workerName=' +
                        JSON.stringify(workerName)
                );
                handlers.diff(workerName, diff);
            })
            .on('log', function (severity: any, text: any) {
                (logger as any)[severity](
                    logSystem,
                    logComponent,
                    logSubCat,
                    text
                );
            })
            .on('banIP', function (ip: any, worker: any) {
                process.send!({ type: 'banIP', ip: ip });
            })
            .on('started', function () {
                _this.setDifficultyForProxyPort(
                    pool,
                    poolOptions.coin.name,
                    poolOptions.coin.algorithm
                );
            });

        pool.start();
        pools[poolOptions.coin.name] = pool;
    });

    // Shared by the proxy setup below and setDifficultyForProxyPort, which
    // used to reach them through `var` hoisting out of the block.
    const logSystem = 'Switching';
    const logComponent = 'Setup';

    if (portalConfig.switching) {
        const logSubCat = 'Thread ' + (parseInt(forkId as string) + 1);

        let proxyState: any = {};

        //
        // Load proxy state for each algorithm from redis which allows NOMP to resume operation
        // on the last pool it was using when reloaded or restarted
        //
        logger.debug(
            logSystem,
            logComponent,
            logSubCat,
            'Loading last proxy state from redis'
        );

        /*redisClient.on('error', function(err){
            logger.debug(logSystem, logComponent, logSubCat, 'Pool configuration failed: ' + err);
        });*/

        redisClient
            .hGetAll('proxyState')
            .catch(function () {
                return {};
            })
            .then(function (obj: any) {
                if (obj && Object.keys(obj).length > 0) {
                    proxyState = obj;
                    logger.debug(
                        logSystem,
                        logComponent,
                        logSubCat,
                        'Last proxy state loaded from redis'
                    );
                }

                //
                // Setup proxySwitch object to control proxy operations from configuration and any restored
                // state.  Each algorithm has a listening port, current coin name, and an active pool to
                // which traffic is directed when activated in the config.
                //
                // In addition, the proxy config also takes diff and varDiff parmeters the override the
                // defaults for the standard config of the coin.
                //
                Object.keys(portalConfig.switching).forEach(
                    function (switchName) {
                        const algorithm =
                            portalConfig.switching[switchName].algorithm;

                        if (!portalConfig.switching[switchName].enabled) return;

                        const initalPool = proxyState.hasOwnProperty(algorithm)
                            ? proxyState[algorithm]
                            : _this.getFirstPoolForAlgorithm(algorithm);
                        proxySwitch[switchName] = {
                            algorithm: algorithm,
                            ports: portalConfig.switching[switchName].ports,
                            currentPool: initalPool,
                            servers: []
                        };

                        Object.keys(proxySwitch[switchName].ports).forEach(
                            function (port) {
                                const f = net
                                    .createServer(function (socket) {
                                        const currentPool =
                                            proxySwitch[switchName].currentPool;

                                        logger.debug(
                                            logSystem,
                                            'Connect',
                                            logSubCat,
                                            'Connection to ' +
                                                switchName +
                                                ' from ' +
                                                socket.remoteAddress +
                                                ' on ' +
                                                port +
                                                ' routing to ' +
                                                currentPool
                                        );

                                        if (pools[currentPool])
                                            pools[currentPool]
                                                .getStratumServer()
                                                .handleNewClient(socket);
                                        else
                                            pools[initalPool]
                                                .getStratumServer()
                                                .handleNewClient(socket);
                                    })
                                    .listen(parseInt(port), function () {
                                        logger.debug(
                                            logSystem,
                                            logComponent,
                                            logSubCat,
                                            'Switching "' +
                                                switchName +
                                                '" listening for ' +
                                                algorithm +
                                                ' on port ' +
                                                port +
                                                ' into ' +
                                                proxySwitch[switchName]
                                                    .currentPool
                                        );
                                    });
                                proxySwitch[switchName].servers.push(f);
                            }
                        );
                    }
                );
            });
    }

    this.getFirstPoolForAlgorithm = function (algorithm: any) {
        let foundCoin = '';
        Object.keys(poolConfigs).forEach(function (coinName) {
            if (poolConfigs[coinName].coin.algorithm == algorithm) {
                if (foundCoin === '') foundCoin = coinName;
            }
        });
        return foundCoin;
    };

    //
    // Called when stratum pool emits its 'started' event to copy the initial diff and vardiff
    // configuation for any proxy switching ports configured into the stratum pool object.
    //
    this.setDifficultyForProxyPort = function (
        pool: any,
        coin: any,
        algo: any
    ) {
        logger.debug(
            logSystem,
            logComponent,
            algo,
            'Setting proxy difficulties after pool start'
        );

        Object.keys(portalConfig.switching).forEach(function (switchName) {
            if (!portalConfig.switching[switchName].enabled) return;

            const switchAlgo = portalConfig.switching[switchName].algorithm;
            if (pool.options.coin.algorithm !== switchAlgo) return;

            // we know the switch configuration matches the pool's algo, so setup the diff and
            // vardiff for each of the switch's ports
            for (const port in portalConfig.switching[switchName].ports) {
                if (portalConfig.switching[switchName].ports[port].varDiff)
                    pool.setVarDiff(
                        port,
                        portalConfig.switching[switchName].ports[port].varDiff
                    );

                if (portalConfig.switching[switchName].ports[port].diff) {
                    if (!pool.options.ports.hasOwnProperty(port))
                        pool.options.ports[port] = {};
                    pool.options.ports[port].diff =
                        portalConfig.switching[switchName].ports[port].diff;
                }
            }
        });
    };
}
