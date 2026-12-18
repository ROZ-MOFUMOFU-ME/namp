import http from 'http';
import events from 'events';
import async from 'async';

/**
 * The daemon interface interacts with the coin daemon by using the rpc interface.
 * in order to make it work it needs, as constructor, an array of objects containing
 * - 'host'    : hostname where the coin lives
 * - 'port'    : port where the coin accepts rpc connections
 * - 'user'    : username of the coin for the rpc interface
 * - 'password': password for the rpc interface of the coin
 *
 * With two or more daemons one does the work, the first of the list that is of
 * use; the others stand by. All are looked at every five seconds. After three
 * bad looks in a row the first good one of the list takes over ('moved'), and a
 * daemon further up in the list takes over again once it was good for ten
 * minutes. A found block goes to all of them (cmdTo).
 **/

/**
 * Tells whether a daemon is of use: it asks with ask(method, params), and
 * resolves to the height of its chain or rejects. `last` is the height at the
 * look before, if that was a good one. If not, it also writes down which chain
 * that is: instance.chain. A daemon on another chain than the pool's is of no
 * use.
 */
export type Look = (
    ask: (method: string, params: any[]) => Promise<any>,
    last: number | undefined,
    instance: any
) => Promise<number>;

/**
 * With such an error nobody knows whether the daemon has done what it was asked
 * for, which matters for a payment: the answer is lost. Only an error with a
 * number, which is the daemon's own word, and no connection or no login say that
 * nothing was done.
 */
export function mayBeDone(error: any): boolean {
    return (
        !!error &&
        !Number.isInteger(error.code) &&
        error.type !== 'offline' &&
        error.type !== 'unauthorized'
    );
}

interface LookState {
    /** Bad looks in a row. */
    bad: number;
    /** Since when all looks were good (ms). */
    goodSince: number;
    height: number | undefined;
    /** What was wrong at the last look, without numbers, and in how many looks in a row. */
    why: string | null;
    same: number;
    /** Why this daemon is of no use, as the log has it. */
    told: string | null;
}

/** Milliseconds (the tests shorten them). */
export const times = {
    look: 5000, // from the end of one look to the next
    lookAnswer: 5000, // a look that is not finished by then is a bad one
    answer: 30000, // any other request has failed without an answer by then
    block: 600000, // but a found block has longer (cmdTo)
    comeBack: 600000 // how long a daemon further up has to be good to take over again
};
const BAD_LOOKS = 3;
const LATE_BLOCKS = 5;

class DaemonInterface extends events.EventEmitter {
    [key: string]: any;

    constructor(daemons: any, logger: any, look?: Look) {
        super();
        //private members
        const _this = this;
        logger =
            logger ||
            function (severity: any, message: any) {
                console.log(`${severity}: ${message}`);
            };

        const instances = (function () {
            for (let i = 0; i < daemons.length; i++) {
                daemons[i]['index'] = i;
                if (daemons[i].maxSockets)
                    daemons[i].myagent = (http.Agent as any)({
                        maxSockets: daemons[i].maxSockets,
                        keepAlive: false
                    });
                else
                    daemons[i].myagent = (http.Agent as any)({
                        maxSockets: 16,
                        keepAlive: false
                    });
            }
            return daemons;
        })();

        const several = instances.length > 1 && typeof look === 'function';
        const answerLimit = several ? times.answer : 0;
        const states: LookState[] = instances.map(() => ({
            bad: 0,
            goodSince: 0,
            height: undefined,
            why: null,
            same: 0,
            told: null
        }));
        let current: any = several ? null : instances[0]; // the daemon that does the work
        let chain: string | undefined; // the pool's chain: at the first look at which a daemon named its chain and its height, that of the first such one
        let highest = -1; // how far any daemon has been on it
        let bestBefore = -1; // how far the best one was at the look before
        let watchTimer: ReturnType<typeof setTimeout> | undefined;
        let stopped = false;

        const nameOf = (instance: any) =>
            `daemon ${instance.index} (${instance.host || '127.0.0.1'}:${instance.port})`;

        /** What goes wrong in a listener is logged, and ends neither the looks nor this process with its miners. */
        function watch() {
            lookAround().catch((error: any) =>
                logger('error', `After a look at the daemons: ${error.stack}`)
            );
        }

        /** Looks at all daemons, takes another one if need be, and tells how far the one in use is ('height'). */
        async function lookAround() {
            const until = Date.now() + times.lookAnswer;
            const looks = await Promise.allSettled(
                instances.map((instance: any, i: number) =>
                    look!(
                        (method, params) =>
                            ask(instance, method, params, until - Date.now()),
                        states[i].bad ? undefined : states[i].height,
                        instance
                    )
                )
            );
            if (stopped) return;
            watchTimer = setTimeout(watch, times.look);

            const first = instances.find(
                (instance: any, i: number) =>
                    instance.chain && Number.isInteger((looks[i] as any).value)
            );
            if (!chain && first) chain = first.chain;
            const best = Math.max(
                ...looks.map(({ value }: any, i: number) =>
                    Number.isInteger(value) && !isElsewhere(instances[i])
                        ? value
                        : -1
                )
            );
            highest = Math.max(highest, best);
            looks.forEach((result: any, i: number) =>
                judge(instances[i], states[i], result)
            );
            bestBefore = best;
            choose();
            if (current && states[current.index].bad === 0)
                _this.emit('height', states[current.index].height);
        }

        /** Not every daemon can name its chain. */
        function isElsewhere(instance: any) {
            return !!chain && !!instance.chain && instance.chain !== chain;
        }

        function judge(instance: any, state: LookState, result: any) {
            let wrong: string | null = null;
            if (result.status === 'rejected')
                wrong = `${result.reason.message}`;
            else if (isElsewhere(instance))
                wrong = `it is on another chain (${instance.chain}, not ${chain})`;
            else {
                const height = result.value;
                if (!Number.isInteger(height)) wrong = 'it tells no height';
                else if (highest - height > LATE_BLOCKS)
                    wrong = `${highest - height} blocks behind`;
                else if (height < bestBefore)
                    wrong =
                        'lacks a block that another one has had for a while';
                state.height = height;
            }
            if (wrong === null) {
                if (state.bad || !state.goodSince) state.goodSince = Date.now();
                state.bad = 0;
            } else state.bad++;

            // A line in the log when it changes, and when the reason (not its
            // numbers) has been another one for a while; while there is none to
            // work with, the first bad look is worth one.
            const why = wrong === null ? null : wrong.replace(/\d+/g, '');
            state.same = why === state.why ? state.same + 1 : 1;
            state.why = why;
            const useless = state.bad >= (current ? BAD_LOOKS : 1);
            if (
                useless &&
                (state.told === null ||
                    (state.told !== why && state.same >= BAD_LOOKS))
            ) {
                logger('warning', `${nameOf(instance)} is of no use: ${wrong}`);
                state.told = why;
            } else if (why === null && state.told !== null) {
                logger('debug', `${nameOf(instance)} is of use again`);
                state.told = null;
            }
        }

        function choose() {
            const good = instances.filter(
                (instance: any) => states[instance.index].bad === 0
            );
            if (good.length === 0) return;
            if (current === null) {
                current = good[0];
                logger('debug', `Working with ${nameOf(current)}`);
                _this.emit('online');
                return;
            }
            const next =
                states[current.index].bad >= BAD_LOOKS
                    ? good[0]
                    : good.find(
                          (instance: any) =>
                              instance.index < current.index &&
                              Date.now() - states[instance.index].goodSince >=
                                  times.comeBack
                      );
            if (!next) return;
            logger(
                'warning',
                `Working with ${nameOf(next)} now, no longer with ${nameOf(current)}`
            );
            current = next;
            _this.emit('moved', current);
        }

        function ask(
            instance: any,
            method: string,
            params: any[],
            limit: number
        ): Promise<any> {
            return new Promise((resolve, reject) => {
                performHttpRequest(
                    instance,
                    JSON.stringify({
                        jsonrpc: '2.0',
                        method,
                        params,
                        id: Date.now()
                    }),
                    function (error: any, result: any) {
                        // `code` only when the daemon itself said no
                        if (error)
                            reject(
                                Object.assign(
                                    new Error(
                                        error.message || JSON.stringify(error)
                                    ),
                                    { code: error.code }
                                )
                            );
                        else resolve(result.result);
                    },
                    Math.max(limit, 1)
                );
            });
        }

        function init() {
            if (several) {
                watch();
                return;
            }
            isOnline(function (online: any) {
                if (online) _this.emit('online');
            });
        }

        function isOnline(callback: any) {
            cmd('ISONLINEIMPL', [], function (results: any) {
                const allOnline = results.every(function (_result: any) {
                    return !_result.error;
                });
                callback(allOnline);
                if (!allOnline) _this.emit('connectionFailed', results);
            });
        }

        /* The callback gets one answer or one error, also when the daemon stops in the middle of it. It waits for a
           silent daemon as long as that takes, or until the limit (milliseconds), which the requests of a single daemon
           do not have. */
        function performHttpRequest(
            instance: any,
            jsonData: any,
            callback: any,
            limit = 0
        ) {
            let timer: NodeJS.Timeout | undefined;
            let done = function (error: any, result: any, data?: any) {
                done = function () {};
                clearTimeout(timer);
                callback(error, result, data);
            };
            if (limit)
                timer = setTimeout(function () {
                    done(
                        {
                            type: 'timeout',
                            message: `no answer in ${limit / 1000} s`
                        },
                        null
                    );
                    req.destroy();
                }, limit);

            const options = {
                hostname:
                    typeof instance.host === 'undefined'
                        ? '127.0.0.1'
                        : instance.host,
                port: instance.port,
                method: 'POST',
                auth: `${instance.user}:${instance.password}`,
                headers: {
                    // Bitcoin-family daemons accept any content type, but
                    // geth-family ones (Ethash chains: Ethereum, Ethereum
                    // Classic, VirBiCoin) reject the request outright without
                    // this — "invalid content type, only application/json is
                    // supported".
                    'Content-Type': 'application/json',
                    'Content-Length': jsonData.length
                },
                agent: instance.myagent
            };

            const parseJson = function (res: any, data: any) {
                let dataJson;

                if (res.statusCode === 401) {
                    if (!limit)
                        logger(
                            'error',
                            'Unauthorized RPC access - invalid RPC username or password'
                        );
                    done(
                        {
                            type: 'unauthorized',
                            message: 'wrong RPC user or password'
                        },
                        null
                    );
                    return;
                }

                try {
                    dataJson = JSON.parse(data);
                } catch {
                    const repaired = data.replace(/:-nan\b/g, ':0');
                    if (repaired !== data) {
                        parseJson(res, repaired);
                        return;
                    }
                    if (!limit)
                        logger(
                            'error',
                            `Could not parse rpc data from daemon instance  ${
                                instance.index
                            }\nRequest Data: ${jsonData}\nReponse Data: ${data}`
                        );
                }
                // an answer has a result or an error; to a batch it is a list
                const whole = jsonData.startsWith('[')
                    ? Array.isArray(dataJson)
                    : dataJson?.result !== undefined ||
                      dataJson?.error === null;
                if (dataJson?.error || whole)
                    done(dataJson.error, dataJson, data);
                else
                    done(
                        {
                            type: 'request error',
                            message: `HTTP ${res.statusCode}, not an RPC answer`
                        },
                        null
                    );
            };

            const onAnswer = function (res: any) {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', function (chunk: any) {
                    data += chunk;
                });
                res.on('end', function () {
                    parseJson(res, data);
                });
                res.on('close', function () {
                    done(
                        {
                            type: 'request error',
                            message: 'the answer broke off'
                        },
                        null
                    );
                });
            };

            let req: any;
            try {
                req = http.request(options, onAnswer);
            } catch (e: any) {
                // a port that is none
                done({ type: 'request error', message: e.message }, null);
                return;
            }

            req.on('error', function (e: any) {
                // it got no connection; with 'errors': at none of the
                // addresses that the name has
                const offline =
                    e.errors || ['connect', 'getaddrinfo'].includes(e.syscall);
                done(
                    {
                        type: offline ? 'offline' : 'request error',
                        message: e.message || e.code
                    },
                    null
                );
            });

            req.end(jsonData);
        }

        //Performs a batch JSON-RPC command - only uses the daemon that does the work
        /* First argument must have:
     [
         [ methodName, [params] ],
         [ methodName, [params] ]
     ]
     */

        function batchCmd(cmdArray: any, callback: any) {
            const requestJson = [];

            for (let i = 0; i < cmdArray.length; i++) {
                requestJson.push({
                    jsonrpc: '2.0',
                    method: cmdArray[i][0],
                    params: cmdArray[i][1],
                    id: Date.now() + Math.floor(Math.random() * 10) + i
                });
            }

            const serializedRequest = JSON.stringify(requestJson);

            performHttpRequest(
                current || instances[0],
                serializedRequest,
                function (error: any, result: any) {
                    if (
                        !error &&
                        !(
                            Array.isArray(result) &&
                            result.length === cmdArray.length
                        )
                    )
                        error = {
                            type: 'request error',
                            message: 'not an answer to each request'
                        };
                    callback(error, result);
                },
                answerLimit
            );
        }

        /* Sends a JSON RPC (http://json-rpc.org/wiki/specification) command to the daemon that does the work.
       The callback function is fired with a list of its one result, or with the result itself when
       streamResults is set to true. */
        function cmd(
            method: any,
            params: any,
            callback: any,
            streamResults?: any,
            returnRawData?: any
        ) {
            send(
                several ? [current || instances[0]] : instances,
                method,
                params,
                callback,
                streamResults,
                returnRawData
            );
        }

        /* The same for the given daemons; the callback is fired with the result of each of them as it comes. When it
           is about a found block, one that stands still has longer: it may take the block when it goes on. */
        function cmdTo(
            targets: any[],
            method: any,
            params: any,
            callback: any,
            isBlock = false
        ) {
            const limit = several && isBlock ? times.block : answerLimit;
            send(targets, method, params, callback, true, false, limit);
        }

        function send(
            targets: any[],
            method: any,
            params: any,
            callback: any,
            streamResults?: any,
            returnRawData?: any,
            limit = answerLimit
        ) {
            const results: any[] = [];

            async.each(
                targets,
                function (instance: any, eachCallback: any) {
                    let itemFinished = function (
                        error: any,
                        result: any,
                        data?: any
                    ) {
                        const returnObj: any = {
                            error,
                            response: (result || {}).result,
                            instance
                        };
                        if (returnRawData) returnObj.data = data;
                        if (streamResults) callback(returnObj);
                        else results.push(returnObj);
                        eachCallback();
                        itemFinished = function () {};
                    };

                    if (method === 'ISONLINEIMPL') {
                        method = 'getnetworkinfo';
                    }

                    if (method === 'getnetworkinfo' && instance.noNetworkInfo) {
                        method = 'getinfo';
                    }

                    const requestJson = JSON.stringify({
                        // Declared on every request: Bitcoin-family daemons accept
                        // the marker, and some geth-family builds refuse requests
                        // without it ("Unsupported JSON-RPC protocol version").
                        jsonrpc: '2.0',
                        method:
                            method !== 'getnetworkinfo'
                                ? method
                                : instance.noNetworkInfo
                                  ? 'getinfo'
                                  : method,
                        params,
                        id: Date.now() + Math.floor(Math.random() * 10)
                    });

                    performHttpRequest(
                        instance,
                        requestJson,
                        function (error: any, result: any, data: any) {
                            itemFinished(error, result, data);
                        },
                        limit
                    );
                },
                function () {
                    if (!streamResults) {
                        callback(results);
                    }
                }
            );
        }

        //public members

        this.init = init;
        this.isOnline = isOnline;
        this.cmd = cmd;
        this.cmdTo = cmdTo;
        this.batchCmd = batchCmd;
        this.instances = instances;
        this.inUse = () => current;
        this.stop = function () {
            stopped = true;
            clearTimeout(watchTimer);
        };
    }
}

export default { interface: DaemonInterface };
