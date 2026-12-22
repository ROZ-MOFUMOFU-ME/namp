import https from 'https';
import net from 'net';
import tls from 'tls';
import events from 'events';

import { buildTlsServerOptions } from './tlsUtil.ts';
import { listenDualStack, normalizeIp } from './netUtil.ts';

import * as util from './util.ts';

import varDiff from './varDiff.ts';
import algos, { diff1 } from './algoProperties.ts';

const isValidHexRegex = /^[0-9A-Fa-f]+$/;
// How many names one connection may log in with.
const MAX_LOGINS = 1000;
// How long the difficulty before a change still counts, from the first job
// after it.
const PREVIOUS_DIFFICULTY_MS = 60000;

/**
 * A difficulty the miner chose itself (mining.suggest_difficulty,
 * mining.suggest_target, the password's d= and md=), bounded by its port:
 * varDiff's [minDiff, maxDiff] when the port has one, never below the port's
 * fixed difficulty otherwise. null when the value is unusable or the port
 * gives no bound, and then the miner's choice is ignored: a miner must never
 * get a difficulty below what its port allows (a tiny one makes nearly every
 * hash a share and floods the pool).
 */
export function boundMinerDifficulty(suggested: any, port: any): number | null {
    const d = Number(suggested);
    if (!Number.isFinite(d) || d <= 0) return null;
    const p = port || {};
    const vd = p.varDiff;
    const lo = vd && vd.minDiff > 0 ? vd.minDiff : p.diff;
    const hi = vd && vd.maxDiff > 0 ? vd.maxDiff : Infinity;
    if (!(lo > 0)) return null;
    return Math.min(Math.max(d, lo), hi);
}

/**
 * The difficulty a mining.suggest_target target stands for: diff1 times the
 * algorithm's multiplier, divided by the target (hex, at most 64 digits, not
 * zero). null for anything else.
 */
export function difficultyOfTarget(
    target: any,
    algorithm: string
): number | null {
    if (
        typeof target !== 'string' ||
        target.length === 0 ||
        target.length > 64 ||
        !isValidHexRegex.test(target)
    )
        return null;
    const t = Number(BigInt(`0x${target}`));
    if (!(t > 0)) return null;
    const multiplier = Number((algos as any)[algorithm]?.multiplier) || 1;
    return (Number(diff1) * multiplier) / t;
}

const SubscriptionCounter = function () {
    let count = 0;
    const padding = 'deadbeefcafebabe';
    return {
        next() {
            count++;
            if (Number.MAX_VALUE === count) count = 0;
            return padding + util.packInt64LE(count).toString('hex');
        }
    };
};

const NiceHashAPI = function (this: any) {
    const _this = this;
    this.url = 'https://api2.nicehash.com/main/api/v2/public/buy/info';
    this.options = {
        agent: new https.Agent({
            keepAlive: true
        })
    };
    this.refresh = function () {
        return new Promise(function (resolve, reject) {
            https
                .get(_this.url, _this.options, function (result: any) {
                    let error;
                    if (result.statusCode !== 200) {
                        error = new Error(
                            `Request Failed.\nStatus Code: ${result.statusCode}`
                        );
                    } else if (
                        !/^application\/json/.test(
                            result.headers['content-type']
                        )
                    ) {
                        error = new Error(
                            `Invalid content-type.\nExpected application/json but received ${result.headers['content-type']}`
                        );
                    }
                    if (error) {
                        result.resume();
                        reject(error);
                        return;
                    }
                    result.setEncoding('utf8');
                    let rawData = '';
                    result.on('data', function (chunk: any) {
                        rawData += chunk;
                    });
                    result.on('end', function () {
                        try {
                            resolve(JSON.parse(rawData));
                        } catch (e) {
                            reject(e);
                        }
                    });
                })
                .on('error', function (e: any) {
                    reject(e);
                });
        });
    };
};

// Some initial information
let niceHashAPIData: any = {
    cryptonightheavy: {
        down_step: -0.0001,
        min_diff_working: 400000,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'MH',
        min_diff_initial: 400000,
        algo: 31,
        multi: 1000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    x11: {
        down_step: -0.0001,
        min_diff_working: 128,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'TH',
        min_diff_initial: 31,
        algo: 3,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    grincuckaroo29: {
        down_step: -0.0001,
        min_diff_working: 512,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'kG',
        min_diff_initial: 64,
        algo: 38,
        multi: 1000000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    cryptonightv8: {
        down_step: -0.0001,
        min_diff_working: 400000,
        min_limit: 0.1,
        max_limit: 10000,
        speed_text: 'MH',
        min_diff_initial: 400000,
        algo: 34,
        multi: 1000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    x13: {
        down_step: -0.0001,
        min_diff_working: 2,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 0.5,
        algo: 4,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    grincuckatoo31: {
        down_step: -0.0001,
        min_diff_working: 512,
        min_limit: 0.02,
        max_limit: 20000,
        speed_text: 'kG',
        min_diff_initial: 64,
        algo: 39,
        multi: 1000000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    zhash: {
        down_step: -0.0001,
        min_diff_working: 4096,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'MSol',
        min_diff_initial: 1024,
        algo: 36,
        multi: 1000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    x16rv2: {
        down_step: -0.0001,
        min_diff_working: 16,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'GH',
        min_diff_initial: 8,
        algo: 46,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    blake2s: {
        down_step: -0.0001,
        min_diff_working: 256,
        min_limit: 1,
        max_limit: 1000000,
        speed_text: 'TH',
        min_diff_initial: 128,
        algo: 28,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    nist5: {
        down_step: -0.0001,
        min_diff_working: 4,
        min_limit: 0.04,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 2,
        algo: 7,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    beamv2: {
        down_step: -0.0001,
        min_diff_working: 8192,
        min_limit: 1,
        max_limit: 1000000,
        speed_text: 'kSol',
        min_diff_initial: 2048,
        algo: 45,
        multi: 1000000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    quark: {
        down_step: -0.0001,
        min_diff_working: 0.2,
        min_limit: 0.02,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 0.1,
        algo: 12,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    scrypt: {
        down_step: -0.001,
        min_diff_working: 1000000,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 500000,
        algo: 0,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    skunk: {
        down_step: -0.0001,
        min_diff_working: 10,
        min_limit: 0.4,
        max_limit: 200000,
        speed_text: 'GH',
        min_diff_initial: 2,
        algo: 29,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    sha256asicboost: {
        down_step: -0.0001,
        min_diff_working: 1000000,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'PH',
        min_diff_initial: 500000,
        algo: 35,
        multi: 0.000001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    daggerhashimoto: {
        down_step: -0.0001,
        min_diff_working: 2,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 1,
        algo: 20,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    lyra2z: {
        down_step: -0.0001,
        min_diff_working: 64,
        min_limit: 1,
        max_limit: 50000,
        speed_text: 'GH',
        min_diff_initial: 16,
        algo: 32,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    lbry: {
        down_step: -0.0001,
        min_diff_working: 32768,
        min_limit: 10,
        max_limit: 10000000,
        speed_text: 'TH',
        min_diff_initial: 4095,
        algo: 23,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    sha256: {
        down_step: -0.0001,
        min_diff_working: 1000000,
        min_limit: 0.05,
        max_limit: 50000,
        speed_text: 'PH',
        min_diff_initial: 500000,
        algo: 1,
        multi: 0.000001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    cryptonightv7: {
        down_step: -0.0001,
        min_diff_working: 400000,
        min_limit: 0.04,
        max_limit: 10000,
        speed_text: 'MH',
        min_diff_initial: 400000,
        algo: 30,
        multi: 1000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    lyra2rev3: {
        down_step: -0.0001,
        min_diff_working: 512,
        min_limit: 0.5,
        max_limit: 500000,
        speed_text: 'GH',
        min_diff_initial: 64,
        algo: 40,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    decred: {
        down_step: -0.0001,
        min_diff_working: 8,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'PH',
        min_diff_initial: 1,
        algo: 21,
        multi: 0.000001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    grincuckarood29: {
        down_step: -0.0001,
        min_diff_working: 512,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'kG',
        min_diff_initial: 64,
        algo: 44,
        multi: 1000000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    cryptonight: {
        down_step: -0.0001,
        min_diff_working: 6400000,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'GH',
        min_diff_initial: 6400000,
        algo: 22,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    equihash: {
        down_step: -0.0001,
        min_diff_working: 131072,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'MSol',
        min_diff_initial: 65534,
        algo: 24,
        multi: 1000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    cuckoocycle: {
        down_step: -0.0001,
        min_diff_working: 512,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'kG',
        min_diff_initial: 128,
        algo: 43,
        multi: 1000000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    qubit: {
        down_step: -0.0001,
        min_diff_working: 8,
        min_limit: 0.1,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 4,
        algo: 11,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    lyra2rev2: {
        down_step: -0.0001,
        min_diff_working: 1024,
        min_limit: 0.1,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 256,
        algo: 14,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    neoscrypt: {
        down_step: -0.0001,
        min_diff_working: 65535,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'GH',
        min_diff_initial: 16383,
        algo: 8,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    cryptonightr: {
        down_step: -0.0001,
        min_diff_working: 800000,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'MH',
        min_diff_initial: 800000,
        algo: 42,
        multi: 1000,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    keccak: {
        down_step: -0.0001,
        min_diff_working: 8191,
        min_limit: 0.01,
        max_limit: 10000,
        speed_text: 'TH',
        min_diff_initial: 2047,
        algo: 5,
        multi: 0.001,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    },
    x16r: {
        down_step: -0.0001,
        min_diff_working: 16,
        min_limit: 0.1,
        max_limit: 100000,
        speed_text: 'GH',
        min_diff_initial: 8,
        algo: 33,
        multi: 1,
        min_price: 0.0001,
        max_price: 100,
        min_amount: 0.005
    }
};
// let niceHashAPITimeout = -1; // Removed as unused
const niceHashMiningAlgorithmsReducer = function (
    accumulator: any,
    algorithm: any
) {
    const name = algorithm.name.toLowerCase();
    delete algorithm.name;
    accumulator[name] = algorithm;
    return accumulator;
};
const updateNiceHashData = function (apiData: any) {
    niceHashAPIData = apiData.miningAlgorithms.reduce(
        niceHashMiningAlgorithmsReducer,
        {}
    );
};
const handleNiceHashAPIError = function (error: any) {
    // TODO: Use the logging system!
    console.error(error);
};
const rescheduleNiceHashAPIUpdate = function () {
    // unref: keep refreshing while the pool runs, but never hold the process
    // open for it — tests, the stats module and CLI tools import this file
    // too, and a bare timer here kept their event loops alive forever.
    setTimeout(maybeUpdateNiceHashAPIInformation, 300000).unref();
};
const niceHashAPIHandler = new (NiceHashAPI as any)();
const maybeUpdateNiceHashAPIInformation = function () {
    niceHashAPIHandler
        .refresh()
        .then(updateNiceHashData)
        .catch(handleNiceHashAPIError)
        .finally(rescheduleNiceHashAPIUpdate);
};
// Scheduled, not immediate: importing a module must not fire network
// requests. Until the first refresh lands, the static defaults above apply
// (which is also the behaviour whenever the API is unreachable).
rescheduleNiceHashAPIUpdate();

/**
 * Defining each client that connects to the stratum server.
 * Emits:
 *  - subscription(obj, cback(error, extraNonce1, extraNonce2Size))
 *  - submit(data(name, jobID, extraNonce2, ntime, nonce))
 **/
class StratumClient extends events.EventEmitter {
    [key: string]: any;

    constructor(options: any) {
        super();
        let pendingDifficulty: any = null;
        // until when a share may still be of the difficulty before the last
        // change
        let previousUntil: number | null = null;
        //private members
        this.socket = options.socket;

        // the names this connection has asked to log in with, each with its
        // password and whether it may mine (undefined until the answer)
        const logins = new Map<
            string,
            { password: string; authorized?: boolean }
        >();
        this.logins = logins;

        this.remoteAddress = normalizeIp(options.socket.remoteAddress);

        const banning = options.banning;

        const _this = this;

        const emitLog = function (text: any) {
            _this.emit('log', 'debug', text);
        };

        this.supportsExtranonceSubscribe = false;
        this.initialDifficulty = -1;
        this.minimumDifficulty = -1;
        this.isSoloMining = false;

        this.lastActivity = Date.now();

        this.shares = { valid: 0, invalid: 0 };

        const considerBan =
            !banning || !banning.enabled
                ? function () {
                      return false;
                  }
                : function (shareValid: any) {
                      if (shareValid === true) _this.shares.valid++;
                      else _this.shares.invalid++;
                      const totalShares =
                          _this.shares.valid + _this.shares.invalid;
                      if (totalShares >= banning.checkThreshold) {
                          const percentBad =
                              (_this.shares.invalid / totalShares) * 100;
                          if (percentBad < banning.invalidPercent)
                              //reset shares
                              _this.shares = { valid: 0, invalid: 0 };
                          else {
                              _this.emit(
                                  'triggerBan',
                                  `${_this.shares.invalid} out of the last ${totalShares} shares were invalid`
                              );
                              _this.socket.destroy();
                              return true;
                          }
                      }
                      return false;
                  };

        this.init = function init() {
            setupSocket();
        };

        function handleMessage(message: any) {
            switch (message.method) {
                case 'mining.extranonce.subscribe':
                    handleExtraNonceSubscribe(message);
                    break;
                case 'mining.subscribe':
                    emitLog('mining.subscribe message from  miners');
                    handleSubscribe(message);
                    break;
                case 'mining.authorize':
                    emitLog('mining.authorize message from  miner');
                    handleAuthorize(message, true /*reply to socket*/);
                    break;
                case 'mining.get_multiplier':
                    emitLog('mining.get_multiplier message from  miner');
                    _this.emit('log', algos[options.coin.algorithm].multiplier);
                    sendJson({
                        id: null,
                        result: [algos[options.coin.algorithm].multiplier],
                        method: 'mining.get_multiplier'
                    });
                    break;
                case 'ping':
                    emitLog('ping message from  miner');
                    _this.lastActivity = Date.now();
                    sendJson({
                        id: null,
                        result: [],
                        method: 'pong'
                    });
                    break;
                case 'mining.configure':
                    emitLog('mining.configure message from  miner');
                    handleConfigure(message);
                    break;
                case 'mining.submit':
                    _this.lastActivity = Date.now();
                    emitLog('mining.submit message from  miner');
                    handleSubmit(message);
                    break;
                case 'mining.get_transactions':
                    sendJson({
                        id: null,
                        result: [],
                        error: true
                    });
                    emitLog('mining.get_transactionsfrom  miner, message = %s');
                    break;
                case 'mining.suggest_target':
                    handleSuggestTarget(message);
                    break;
                case 'mining.suggest_difficulty':
                    handleSuggestDifficulty(message);
                    break;
                default:
                    _this.emit('unknownStratumMethod', message);
                    break;
            }
        }

        function handleExtraNonceSubscribe(message: any) {
            _this.supportsExtranonceSubscribe = true;
            sendJson({
                id: message.id,
                result: true,
                error: null
            });
        }

        function handleSubscribe(message: any) {
            if (!_this._authorized) {
                _this.requestedSubscriptionBeforeAuth = true;
            }

            if (
                message.params &&
                typeof message.params[0] === 'string' &&
                message.params[0].toLowerCase().indexOf('nicehash/') === 0
            ) {
                let coinAlgo = options.coin.algorithm.toLowerCase();
                switch (coinAlgo) {
                    case 'lyra2re2':
                        coinAlgo = 'lyra2rev2';
                        break;
                    case 'lyra2v3':
                        coinAlgo = 'lyra2rev3';
                        break;
                    default:
                        break;
                }
                if (options.coin.version_mask) {
                    coinAlgo += 'asicboost';
                }
                const niceHashData = niceHashAPIData[coinAlgo];
                if (niceHashData) {
                    _this.initialDifficulty = Math.max(
                        _this.initialDifficulty,
                        niceHashData.min_diff_initial
                    );
                    if (
                        !_this.varDiff ||
                        _this.minimumDifficulty < niceHashData.min_diff_working
                    ) {
                        if (_this.varDiff) {
                            _this.varDiff.removeAllListeners();
                        }
                        _this.varDiff = new (varDiff as any)(
                            options.socket.localPort,
                            Object.assign(
                                {},
                                options.defaultVarDiff || {
                                    targetTime: 15,
                                    retargetTime: 90,
                                    variancePercent: 30
                                },
                                {
                                    minDiff: niceHashData.min_diff_working,
                                    maxDiff: 2 * niceHashData.min_diff_working
                                }
                            )
                        );
                        _this.varDiff.manageClient(_this);
                    }
                }
            }

            _this.emit(
                'subscription',
                {},
                function (error: any, extraNonce1: any, extraNonce2Size: any) {
                    if (error) {
                        sendJson({
                            id: message.id,
                            result: null,
                            error
                        });
                        return;
                    }
                    _this.extraNonce1 = extraNonce1;
                    sendJson({
                        id: message.id,
                        result: [
                            [
                                [
                                    'mining.set_difficulty',
                                    options.subscriptionId
                                ],
                                ['mining.notify', options.subscriptionId]
                            ],
                            extraNonce1,
                            extraNonce2Size
                        ],
                        error: null
                    });
                }
            );
        }

        function handleAuthorize(message: any, replyToSocket: any) {
            // Both come from the network. A login that is not a string is
            // refused; the password is optional (some miners send none) and
            // is parsed for "d=" and the like below, so it must be a string.
            const params = Array.isArray(message.params) ? message.params : [];
            if (typeof params[0] !== 'string') {
                if (replyToSocket) {
                    sendJson({
                        id: message.id,
                        result: false,
                        error: [20, 'invalid params', null]
                    });
                }
                return;
            }
            const workerName: string = params[0];
            const before = logins.get(workerName);
            if (!before && logins.size >= MAX_LOGINS) {
                if (replyToSocket) {
                    sendJson({
                        id: message.id,
                        result: false,
                        error: [20, 'too many workers', null]
                    });
                }
                return;
            }
            _this.workerName = workerName;
            _this.workerPass =
                typeof params[1] === 'string'
                    ? params[1]
                    : params[1] == null
                      ? ''
                      : String(params[1]);
            // a name that logs in once more goes on mining until the answer
            const login = {
                password: _this.workerPass,
                authorized: before?.authorized
            };
            logins.set(workerName, login);
            options.authorizeFn(
                _this.remoteAddress,
                options.socket.localPort,
                workerName,
                _this.workerPass,
                function (result: any) {
                    login.authorized = !result.error && result.authorized;
                    // a name that is refused takes nothing from the others of
                    // a proxy
                    _this.authorized = [...logins.values()].some(
                        (l) => l.authorized
                    );

                    if (replyToSocket) {
                        sendJson({
                            id: message.id,
                            result: login.authorized,
                            error: result.error
                        });
                    }

                    // If the authorizer wants us to close the socket lets do it.
                    if (result.disconnect === true) {
                        options.socket.destroy();
                    } else {
                        const passwordArgs = _this.workerPass.split(',');
                        for (let i = 0; i < passwordArgs.length; i++) {
                            const key = passwordArgs[i].substr(
                                0,
                                passwordArgs[i].indexOf('=')
                            );
                            // d= (starting difficulty) and md= (minimum
                            // difficulty) are the miner's own choice, so they
                            // are bounded by the port like a suggestion.
                            switch (key.toLowerCase()) {
                                case 'd':
                                    _this.initialDifficulty =
                                        boundMinerDifficulty(
                                            parseInt(
                                                passwordArgs[i].substr(
                                                    passwordArgs[i].indexOf(
                                                        '='
                                                    ) + 1
                                                )
                                            ),
                                            options.portConfig
                                        ) ?? -1;
                                    break;
                                case 'md':
                                    if (!_this.varDiff) {
                                        _this.minimumDifficulty =
                                            boundMinerDifficulty(
                                                parseInt(
                                                    passwordArgs[i].substr(
                                                        passwordArgs[i].indexOf(
                                                            '='
                                                        ) + 1
                                                    )
                                                ),
                                                options.portConfig
                                            ) ?? -1;
                                        if (
                                            options.defaultVarDiff &&
                                            _this.minimumDifficulty > -1
                                        ) {
                                            _this.varDiff = new (
                                                varDiff as any
                                            )(
                                                options.socket.localPort,
                                                Object.assign(
                                                    {},
                                                    options.defaultVarDiff,
                                                    {
                                                        minDiff:
                                                            _this.minimumDifficulty,
                                                        maxDiff:
                                                            2 *
                                                            _this.minimumDifficulty
                                                    }
                                                )
                                            );
                                            _this.varDiff.manageClient(_this);
                                        }
                                    }
                                    break;
                                case 'm':
                                    _this.isSoloMining =
                                        passwordArgs[i]
                                            .substr(
                                                passwordArgs[i].indexOf('=') + 1
                                            )
                                            .trim()
                                            .toLowerCase() === 'solo';
                                    break;
                                default:
                                    break;
                            }
                        }
                        if (_this.requestedSubscriptionBeforeAuth) {
                            if (_this.initialDifficulty > 0) {
                                _this.sendDifficulty(_this.initialDifficulty);
                            }
                        }
                    }
                }
            );
        }

        function handleSubmit(message: any) {
            if (!_this.authorized) {
                sendJson({
                    id: message.id,
                    result: null,
                    error: [24, 'unauthorized worker', null]
                });
                // no offence while a login still waits for its answer
                if (
                    ![...logins.values()].some(
                        (login) => login.authorized === undefined
                    )
                )
                    considerBan(false);
                return;
            }
            if (!_this.extraNonce1) {
                sendJson({
                    id: message.id,
                    result: null,
                    error: [25, 'not subscribed', null]
                });
                considerBan(false);
                return;
            }
            // Worker name, job id, extranonce2, ntime and nonce: five strings
            // (a sixth, the version bits, is checked below when it is used).
            // The last three are hex and go on in lower case: the duplicate
            // check compares text, so a share must have one spelling only.
            if (
                !Array.isArray(message.params) ||
                message.params.length < 5 ||
                !message.params
                    .slice(0, 5)
                    .every((p: any) => typeof p === 'string') ||
                !message.params
                    .slice(2, 5)
                    .every((p: any) => isValidHexRegex.test(p))
            ) {
                sendJson({
                    id: message.id,
                    result: null,
                    error: [20, 'invalid params', null]
                });
                considerBan(false);
                return;
            }
            // Whose share it is. Nobody has checked the name in it, so it has
            // to be one that has logged in here: any other may be no address
            // at all, and a proxy's other miners are not to get it either (nor
            // a ban for it). A connection with one login has no other miners:
            // there the share is its own, whatever name it has.
            const name =
                logins.size === 1
                    ? logins.keys().next().value!
                    : message.params[0];
            if (!logins.get(name)?.authorized) {
                sendJson({
                    id: message.id,
                    result: null,
                    error: [24, 'unauthorized worker', null]
                });
                return;
            }
            // The previous difficulty is for work the miner had from before
            // the change. Without an end, a miner that never took the new one
            // got more than its work: its low shares at the old difficulty and
            // its high ones at the new.
            if (previousUntil !== null && Date.now() > previousUntil) {
                _this.previousDifficulty = undefined;
                previousUntil = null;
            }
            const params: any = {
                name,
                jobId: message.params[1],
                extraNonce2: message.params[2].toLowerCase(),
                nTime: message.params[3].toLowerCase(),
                nonce: message.params[4].toLowerCase()
            };

            if (
                options.coin.version_mask &&
                isValidHexRegex.test(options.coin.version_mask) &&
                message.params.length > 5 &&
                isValidHexRegex.test(message.params[5])
            ) {
                const versionMask = parseInt(message.params[5], 16);
                if (
                    versionMask &&
                    (~parseInt(options.coin.version_mask, 16) & versionMask) !==
                        0
                ) {
                    sendJson({
                        id: message.id,
                        result: null,
                        error: [6, 'invalid version mask', null]
                    });
                    considerBan(false);
                    return;
                }
                params.versionMask = versionMask;
            }

            _this.emit('submit', params, function (error: any, result: any) {
                if (!considerBan(result)) {
                    sendJson({
                        id: message.id,
                        result,
                        error
                    });
                }
            });
        }

        // mining.suggest_target: the share target the miner prefers (hex).
        // It is the difficulty diff1 × multiplier ÷ target and is taken like
        // mining.suggest_difficulty, bounded by the port. (It used to divide
        // the difficulty by the target itself, so any target took the
        // difficulty to almost 0 and every hash counted as a share.)
        function handleSuggestTarget(message: any) {
            const target = Array.isArray(message.params)
                ? message.params[0]
                : undefined;
            const difficulty = difficultyOfTarget(
                target,
                options.coin && options.coin.algorithm
            );
            if (difficulty === null) {
                sendJson({
                    id: message.id,
                    result: false,
                    error: [20, 'invalid params', null]
                });
                return;
            }
            sendJson({
                id: message.id,
                result: true,
                error: null
            });
            takeSuggestedDifficulty(difficulty);
        }

        // The difficulty a miner asks for with mining.suggest_difficulty
        // (Bitaxe, Braiins OS, NiceHash and most proxies send one).
        function handleSuggestDifficulty(message: any) {
            sendJson({
                id: message.id,
                result: true,
                error: null
            });
            takeSuggestedDifficulty(message.params && message.params[0]);
        }

        // A suggested difficulty, bounded by the port (unusable ones are
        // ignored). Before subscription the value becomes the starting
        // difficulty; afterwards it takes effect right away with
        // mining.set_difficulty.
        function takeSuggestedDifficulty(suggested: any) {
            const bounded = boundMinerDifficulty(suggested, options.portConfig);
            if (bounded === null) return;
            _this.suggestedDifficulty = bounded;
            if (_this.difficulty > 0 && bounded !== _this.difficulty) {
                _this.sendDifficulty(bounded);
                _this.emit('difficultyChanged', _this.difficulty);
            }
        }

        // BIP 310: the miner lists the extensions it wants plus their
        // parameters; the reply names every one of them, true only for the
        // ones in effect. Version rolling (overt AsicBoost) is granted when
        // the coin carries version_mask, with the mask narrowed to the bits
        // the miner itself asked to roll. A silent or error reply here makes
        // ASIC firmware wait or drop the pool, so every request is answered.
        function handleConfigure(message: any) {
            const params = Array.isArray(message.params) ? message.params : [];
            const requested: string[] = Array.isArray(params[0])
                ? params[0].filter((e: any) => typeof e === 'string')
                : [];
            const extensionParams =
                params[1] && typeof params[1] === 'object' ? params[1] : {};
            const result: Record<string, any> = {};
            for (const ext of requested) result[ext] = false;
            if (
                requested.includes('version-rolling') &&
                options.coin.version_mask &&
                isValidHexRegex.test(options.coin.version_mask)
            ) {
                let mask = parseInt(options.coin.version_mask, 16) >>> 0;
                const minerMask = extensionParams['version-rolling.mask'];
                if (
                    typeof minerMask === 'string' &&
                    isValidHexRegex.test(minerMask)
                ) {
                    mask = (mask & parseInt(minerMask, 16)) >>> 0;
                }
                result['version-rolling'] = true;
                result['version-rolling.mask'] = mask
                    .toString(16)
                    .padStart(8, '0');
            }
            sendJson({ id: message.id, result, error: null });
        }

        function sendJson(...args: any[]) {
            let response = '';
            for (let i = 0; i < arguments.length; i++) {
                response += `${JSON.stringify(arguments[i])}\n`;
            }
            options.socket.write(response);
        }

        function setupSocket() {
            const socket = options.socket;
            let dataBuffer = '';
            socket.setEncoding('utf8');

            if (options.tcpProxyProtocol === true) {
                socket.once('data', function (d: any) {
                    if (d.indexOf('PROXY') === 0) {
                        _this.remoteAddress = d.split(' ')[2];
                    } else {
                        _this.emit('tcpProxyError', d);
                    }
                    _this.emit('checkBan');
                });
            } else {
                _this.emit('checkBan');
            }
            socket.on('data', function (d: any) {
                dataBuffer += d;
                if (Buffer.byteLength(dataBuffer, 'utf8') > 10240) {
                    //10KB
                    dataBuffer = '';
                    _this.emit('socketFlooded');
                    socket.destroy();
                    return;
                }
                if (dataBuffer.indexOf('\n') !== -1) {
                    const messages = dataBuffer.split('\n');
                    const incomplete =
                        dataBuffer.slice(-1) === '\n' ? '' : messages.pop();
                    messages.forEach(function (message: any) {
                        // Nothing more from a connection already dropped
                        // (malformed line or ban earlier in this chunk).
                        if (message === '' || socket.destroyed) return;
                        let messageJson;
                        try {
                            messageJson = JSON.parse(message);
                        } catch {
                            if (
                                options.tcpProxyProtocol !== true ||
                                d.indexOf('PROXY') !== 0
                            ) {
                                _this.emit('malformedMessage', message);
                                socket.destroy();
                            }
                            return;
                        }

                        if (messageJson) {
                            // A message no handler can take costs its own
                            // connection, not the pool process (an uncaught
                            // throw here ends the fork and every miner on it).
                            try {
                                handleMessage(messageJson);
                            } catch {
                                _this.emit('malformedMessage', message);
                                socket.destroy();
                            }
                        }
                    });
                    dataBuffer = incomplete!;
                }
            });
            socket.on('close', function () {
                _this.emit('socketDisconnect');
            });
            socket.on('error', function (err: any) {
                if (err.code !== 'ECONNRESET') _this.emit('socketError', err);
            });
        }

        this.getLabel = function () {
            return `${_this.workerName || '(unauthorized)'} [${_this.remoteAddress}]`;
        };

        this.enqueueNextDifficulty = function (requestedNewDifficulty: any) {
            pendingDifficulty = requestedNewDifficulty;
            return true;
        };

        //public members

        /**
         * IF the given difficulty is valid and new it'll send it to the client.
         * returns boolean
         **/
        this.sendDifficulty = function (this: any, difficulty: any) {
            if (difficulty === this.difficulty) return false;

            _this.previousDifficulty = _this.difficulty;
            previousUntil = null;
            _this.difficulty = difficulty;
            sendJson({
                id: null,
                method: 'mining.set_difficulty',
                params: [difficulty] //[512],
            });
            return true;
        };

        this.sendMiningJob = function (jobParams: any, odoKey: any) {
            const lastActivityAgo = Date.now() - _this.lastActivity;
            if (lastActivityAgo > options.connectionTimeout * 1000) {
                _this.emit(
                    'socketTimeout',
                    `last submitted a share was ${(lastActivityAgo / 1000) | 0} seconds ago`
                );
                _this.socket.destroy();
                return;
            }
            if (pendingDifficulty !== null) {
                const result = _this.sendDifficulty(pendingDifficulty);
                pendingDifficulty = null;
                if (result) {
                    _this.emit('difficultyChanged', _this.difficulty);
                }
            }
            const json: any = {
                id: null,
                method: 'mining.notify',
                params: jobParams
            };

            if (odoKey !== null) {
                json.odokey = odoKey;
            }

            /*// Debug: Dump mining.notify JSON sent to miner
        console.log('[DEBUG][stratum] sendMiningJob:', JSON.stringify(json));*/

            sendJson(json);

            // the first job of the new difficulty: work from before it ends
            // soon
            if (_this.previousDifficulty && previousUntil === null)
                previousUntil = Date.now() + PREVIOUS_DIFFICULTY_MS;
        };

        this.manuallyAuthClient = function (username: any, password: any) {
            handleAuthorize(
                { id: 1, params: [username, password] },
                false /*do not reply to miner*/
            );
        };

        this.manuallySetValues = function (otherClient: any) {
            _this.extraNonce1 = otherClient.extraNonce1;
            _this.previousDifficulty = otherClient.previousDifficulty;
            _this.difficulty = otherClient.difficulty;
        };
    }
}

/**
 * The actual stratum server.
 * It emits the following Events:
 *   - 'client.connected'(StratumClientInstance) - when a new miner connects
 *   - 'client.disconnected'(StratumClientInstance) - when a miner disconnects. Be aware that the socket cannot be used anymore.
 *   - 'started' - when the server is up and running
 **/
class StratumServer extends events.EventEmitter {
    [key: string]: any;

    constructor(options: any, authorizeFn: any) {
        super();
        //private members

        //ports, connectionTimeout, jobRebroadcastTimeout, banning, haproxy, authorizeFn

        const bannedMS = options.banning ? options.banning.time * 1000 : null;

        const _this = this;
        const stratumClients: any = {};
        const subscriptionCounter = SubscriptionCounter();
        let rebroadcastTimeout: any;
        let purgeInterval: any;
        let stopped = false;
        // Listening servers, kept so the pool can shut them down (tests, and any
        // graceful shutdown path); the pool itself runs them for its lifetime.
        const listeners: any[] = [];
        const bannedIPs: any = {};

        function checkBan(client: any) {
            if (
                options.banning &&
                options.banning.enabled &&
                client.remoteAddress in bannedIPs
            ) {
                const bannedTime = bannedIPs[client.remoteAddress];
                const bannedTimeAgo = Date.now() - bannedTime;
                const timeLeft = bannedMS! - bannedTimeAgo;
                if (timeLeft > 0) {
                    client.socket.destroy();
                    client.emit('kickedBannedIP', (timeLeft / 1000) | 0);
                } else {
                    delete bannedIPs[client.remoteAddress];
                    client.emit('forgaveBannedIP');
                }
            }
        }

        /*
         * While paused (shares cannot be recorded, see shareProcessor.ts) new
         * miners are turned away, including ones a switching port hands over,
         * and pause() drops the connected ones, so their mining software moves
         * on to its other pools.
         */
        let paused = false;
        this.pause = function () {
            paused = true;
            for (const id of Object.keys(stratumClients)) {
                stratumClients[id].socket.destroy();
            }
        };
        this.resume = function () {
            paused = false;
        };

        this.handleNewClient = function (socket: net.Socket) {
            if (paused) {
                socket.destroy();
                return null;
            }
            socket.setKeepAlive(true);
            const subscriptionId = subscriptionCounter.next();
            const client = new StratumClient({
                subscriptionId,
                authorizeFn,
                socket,
                banning: options.banning,
                connectionTimeout: options.connectionTimeout,
                tcpProxyProtocol: options.tcpProxyProtocol,
                coin: options.coin,
                dynamicVarDiff: options.dynamicVarDiff,
                portConfig: options.ports[socket.localPort ?? -1] || {}
            });

            stratumClients[subscriptionId] = client;
            _this.emit('client.connected', client);
            client
                .on('socketDisconnect', function () {
                    _this.removeStratumClientBySubId(subscriptionId);
                    _this.emit('client.disconnected', client);
                })
                .on('checkBan', function () {
                    checkBan(client);
                })
                .on('triggerBan', function () {
                    _this.addBannedIP(client.remoteAddress);
                })
                .init();
            return subscriptionId;
        };

        this.broadcastMiningJobs = function (jobParams: any, odoKey: any) {
            for (const clientId in stratumClients) {
                const client = stratumClients[clientId];
                client.sendMiningJob(jobParams, odoKey);
            }
            /* Some miners will consider the pool dead if it doesn't receive a job for around a minute.
           So every time we broadcast jobs, set a timeout to rebroadcast in X seconds unless cleared. */
            _this.armRebroadcast();
        };

        /** Start the countdown to the next 'broadcastTimeout' again. The pool also calls it when a
         *  rebroadcast got no template (a daemon still loading), which used to end the rebroadcasts. */
        this.armRebroadcast = function () {
            if (stopped) return;
            clearTimeout(rebroadcastTimeout);
            rebroadcastTimeout = setTimeout(function () {
                _this.emit('broadcastTimeout');
            }, options.jobRebroadcastTimeout * 1000);
        };

        (function init() {
            //Interval to look through bannedIPs for old bans and remove them in order to prevent a memory leak
            if (options.banning && options.banning.enabled) {
                purgeInterval = setInterval(function () {
                    for (const ip in bannedIPs) {
                        const banTime = bannedIPs[ip];
                        if (Date.now() - banTime > bannedMS!)
                            delete bannedIPs[ip];
                    }
                }, 1000 * options.banning.purgeInterval);
            }

            //SetupBroadcasting();

            let serversStarted = 0;
            // Ports marked sv2 are served by the Stratum V2 server instead.
            const portKeys = Object.keys(options.ports).filter(
                (port) => !(options.ports[port] && options.ports[port].sv2)
            );
            let tlsServerOptions: any; // built lazily on the first tls:true port, then shared
            const markStarted = function () {
                serversStarted++;
                if (serversStarted == portKeys.length) _this.emit('started');
            };
            if (portKeys.length === 0) {
                // Every port is Stratum V2: nothing to open here.
                process.nextTick(() => _this.emit('started'));
                return;
            }
            // Bind IPv4 (0.0.0.0) explicitly. With host omitted, Node may bind IPv6-only
            // (::) on some platforms (e.g. Node 24 on WSL2), silently refusing IPv4 miners —
            // and WSL2's localhost forwarding only reaches IPv4 listeners. 0.0.0.0 keeps
            // every miner (ccminer/cpuminer over 127.0.0.1 or a real IPv4) working.
            const onConnect = function (socket: any) {
                _this.handleNewClient(socket);
            };
            // Dual-stack, so miners that resolve the pool's AAAA record get in.
            // An unhandled listen error (EADDRINUSE, typically a second pool
            // instance) kills the whole worker, and the master respawns it into
            // the same error forever — a crash loop that buries the actual cause.
            // Say what happened, skip the port and keep the fork alive.
            const listenOn = function (server: any, port: string) {
                listenDualStack(
                    server,
                    parseInt(port),
                    markStarted,
                    function (err: any) {
                        console.error(
                            err.code === 'EADDRINUSE'
                                ? `Stratum port ${port} is already in use — another pool instance is probably running (check pm2 list / ss -ltnp). This fork keeps running without it.`
                                : `Stratum port ${port} failed to open: ${err.message || err}`
                        );
                        markStarted();
                    }
                );
                return server;
            };

            portKeys.forEach(function (port) {
                const portCfg = options.ports[port] || {};
                // A port declared tls:true MUST be served over TLS. If the cert/key is
                // missing or unreadable we refuse to open the port rather than silently
                // downgrading to plaintext — a plaintext fallback would leak the worker
                // credentials that clients send expecting an encrypted channel.
                if (portCfg.tls) {
                    if (tlsServerOptions === undefined)
                        tlsServerOptions = buildTlsServerOptions(
                            options.tlsOptions
                        );
                    if (!tlsServerOptions) {
                        console.error(
                            `Stratum port ${port} has tls:true but the key/cert is missing or unreadable; refusing to open it (no plaintext fallback).`
                        );
                        markStarted();
                        return;
                    }
                    listeners.push(
                        listenOn(
                            tls.createServer(tlsServerOptions, onConnect),
                            port
                        )
                    );
                } else {
                    listeners.push(
                        listenOn(
                            net.createServer(
                                { allowHalfOpen: false },
                                onConnect
                            ),
                            port
                        )
                    );
                }
            });
        })();

        //public members

        /** Stop listening and release the rebroadcast timer. */
        this.stop = function (callback?: () => void) {
            stopped = true;
            clearTimeout(rebroadcastTimeout);
            clearInterval(purgeInterval);
            for (const id of Object.keys(stratumClients)) {
                stratumClients[id]?.socket?.destroy();
            }
            let pending = listeners.length;
            if (!pending) return callback?.();
            for (const listener of listeners) {
                listener.close(() => {
                    if (--pending === 0) callback?.();
                });
            }
        };

        this.addBannedIP = function (ipAddress: any) {
            bannedIPs[ipAddress] = Date.now();
            /*for (var c in stratumClients){
            var client = stratumClients[c];
            if (client.remoteAddress === ipAddress){
                _this.emit('bootedBannedWorker');
            }
        }*/
        };

        this.getStratumClients = function () {
            return stratumClients;
        };

        this.removeStratumClientBySubId = function (subscriptionId: any) {
            delete stratumClients[subscriptionId];
        };

        this.manuallyAddStratumClient = function (clientObj: any) {
            const subId = _this.handleNewClient(clientObj.socket);
            if (subId != null) {
                // not banned!
                for (const [name, { password }] of clientObj.logins)
                    stratumClients[subId].manuallyAuthClient(name, password);
                stratumClients[subId].manuallySetValues(clientObj);
            }
        };
    }
}

export { StratumServer as Server };
