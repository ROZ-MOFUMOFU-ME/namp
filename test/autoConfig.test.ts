import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
    autoBlockRefreshMs,
    measureBlockTime,
    resolveAutoSettings
} from '../src/autoConfig.ts';

/*
 * The settings the master works out at start (src/autoConfig.ts), against
 * small JSON-RPC daemons: a current Bitcoin-type one, an old getinfo-era one,
 * a PoS/PoW one, an Ethash node and one that is not there.
 */

const TIP = 1200;
const T0 = 1_600_000_000;

const notFound = () =>
    Object.assign(new Error('Method not found'), { code: -32601 });

type Handler = (method: string, params: any[]) => any;

/** A JSON-RPC daemon on a free port; "Method not found" comes as HTTP 404. */
async function startDaemon(handler: Handler) {
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
            const { id, method, params } = JSON.parse(body);
            calls.push(method);
            let status = 200;
            let reply: any;
            try {
                reply = {
                    id,
                    result: handler(method, params ?? []),
                    error: null
                };
            } catch (e: any) {
                if (e.code === -32601) status = 404;
                reply = {
                    id,
                    result: null,
                    error: { code: e.code ?? -1, message: e.message }
                };
            }
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(reply));
        });
    });
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve())
    );
    return {
        port: (server.address() as any).port as number,
        calls,
        close: () =>
            new Promise<void>((resolve) => server.close(() => resolve()))
    };
}

/** A Bitcoin-type chain with `spacing`-second blocks, minus `missing`. */
function bitcoinChain(
    spacing: number,
    missing: string[] = [],
    answers: Record<string, any> = {}
): Handler {
    return (method, params) => {
        if (missing.includes(method)) throw notFound();
        if (method in answers) return answers[method];
        switch (method) {
            case 'getblockcount':
                return TIP;
            case 'getblockhash':
                return 'h' + params[0];
            case 'getblock':
                return {
                    time: T0 + Number(String(params[0]).slice(1)) * spacing
                };
            case 'getdifficulty':
                return 1.5;
            case 'getblockchaininfo':
                return { blocks: TIP };
            case 'getnetworkinfo':
                return {
                    localaddresses: [
                        { address: '203.0.113.5', port: 9401, score: 1 }
                    ]
                };
            case 'getnetworkhashps':
                return 1e9;
            case 'getpeerinfo':
                return [];
        }
        throw notFound();
    };
}

function captureLogger() {
    const lines: string[] = [];
    const at =
        (level: string) =>
        (...args: Array<string | undefined>) => {
            lines.push(`${level} ${args.join(' ')}`);
        };
    return {
        lines,
        debug: at('debug'),
        warning: at('warning'),
        error: at('error'),
        special: at('special')
    };
}

function bitcoinPool(port: number, coin: any = {}, rest: any = {}) {
    return {
        coin: { name: 'testcoin', algorithm: 'sha256', ...coin },
        daemons: [{ host: '127.0.0.1', port, user: 'u', password: 'p' }],
        p2p: { enabled: true, disableTransactions: true },
        ...rest
    };
}

test('autoBlockRefreshMs: a fifth of the block time, 1 to 5 s', () => {
    assert.equal(autoBlockRefreshMs(5), 1000);
    assert.equal(autoBlockRefreshMs(2), 1000);
    assert.equal(autoBlockRefreshMs(12), 2400);
    assert.equal(autoBlockRefreshMs(90), 5000);
    assert.equal(autoBlockRefreshMs(undefined), 5000);
    assert.equal(autoBlockRefreshMs('auto'), 5000);
    assert.equal(autoBlockRefreshMs(0), 5000);
});

test('measureBlockTime averages the last 1,000 blocks of either chain kind', async () => {
    const bitcoin = await startDaemon(bitcoinChain(7));
    const ethash = await startDaemon((method, params) => {
        if (method === 'eth_blockNumber') return '0x' + TIP.toString(16);
        if (method === 'eth_getBlockByNumber')
            return {
                timestamp:
                    '0x' + (T0 + parseInt(params[0], 16) * 13).toString(16)
            };
        throw notFound();
    });
    try {
        assert.equal(await measureBlockTime({ port: bitcoin.port }, false), 7);
        assert.equal(await measureBlockTime({ port: ethash.port }, true), 13);
        // two blocks read, 1,000 apart
        assert.deepEqual(bitcoin.calls, [
            'getblockcount',
            'getblockhash',
            'getblock',
            'getblockhash',
            'getblock'
        ]);
    } finally {
        await bitcoin.close();
        await ethash.close();
    }
});

test('a current daemon: block time, polling, p2p and the flags off', async () => {
    const daemon = await startDaemon(bitcoinChain(5));
    const logger = captureLogger();
    const configs: any = { testcoin: bitcoinPool(daemon.port) };
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        await daemon.close();
    }
    const pool = configs.testcoin;
    assert.equal(pool.coin.blockTime, 5);
    assert.equal(pool.blockRefreshInterval, 1000);
    assert.equal(pool.coin.getInfo, false);
    assert.equal(pool.coin.noNetworkInfo, false);
    assert.equal(pool.coin.noGetnetworkhashps, false);
    assert.equal(pool.p2p.host, '127.0.0.1');
    assert.equal(pool.p2p.port, 9401);
    assert.ok(
        logger.lines.some((l) => l.includes('Automatic settings: ')),
        logger.lines.join('\n')
    );
    assert.ok(!logger.lines.some((l) => l.startsWith('warning')));
});

test('an old daemon: the flags it needs, and the port its inbound peers used', async () => {
    const daemon = await startDaemon(
        bitcoinChain(
            90,
            ['getblockchaininfo', 'getnetworkinfo', 'getnetworkhashps'],
            {
                getpeerinfo: [
                    { inbound: true, addrlocal: '203.0.113.5:7586' },
                    { inbound: true, addrlocal: '[2001:db8::5]:7586' },
                    { inbound: true, addrlocal: '203.0.113.5:9999' },
                    { inbound: false, addrlocal: '203.0.113.5:1234' }
                ]
            }
        )
    );
    const logger = captureLogger();
    const configs: any = { oldcoin: bitcoinPool(daemon.port) };
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        await daemon.close();
    }
    const pool = configs.oldcoin;
    assert.equal(pool.coin.getInfo, true);
    assert.equal(pool.coin.noNetworkInfo, true);
    assert.equal(pool.coin.noGetnetworkhashps, true);
    assert.equal(pool.p2p.port, 7586);
    assert.equal(pool.coin.blockTime, 90);
    assert.equal(pool.blockRefreshInterval, 5000);
    // no getnetworkinfo for the port: the daemon has none
    assert.equal(daemon.calls.filter((m) => m === 'getnetworkinfo').length, 1);
});

test('values written in the config win and cost no calls', async () => {
    const daemon = await startDaemon(bitcoinChain(5));
    const logger = captureLogger();
    const configs: any = {
        testcoin: bitcoinPool(
            daemon.port,
            {
                blockTime: 90,
                getInfo: false,
                noNetworkInfo: false,
                noGetnetworkhashps: true
            },
            {
                blockRefreshInterval: 100,
                p2p: { enabled: true, host: '192.0.2.7', port: 1234 }
            }
        )
    };
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        await daemon.close();
    }
    const pool = configs.testcoin;
    assert.deepEqual(daemon.calls, []);
    assert.equal(pool.coin.blockTime, 90);
    assert.equal(pool.coin.noGetnetworkhashps, true);
    assert.equal(pool.blockRefreshInterval, 100);
    assert.equal(pool.p2p.host, '192.0.2.7');
    assert.equal(pool.p2p.port, 1234);
    // 100 ms is ten template calls a second from every fork
    assert.ok(
        logger.lines.some(
            (l) =>
                l.startsWith('warning') &&
                l.includes('blockRefreshInterval 100 ms')
        ),
        logger.lines.join('\n')
    );
});

test('a PoS/PoW chain is not measured', async () => {
    const daemon = await startDaemon(
        bitcoinChain(45, [], {
            getdifficulty: { 'proof-of-work': 0.01, 'proof-of-stake': 5000 }
        })
    );
    const logger = captureLogger();
    const configs: any = {
        hybrid: bitcoinPool(daemon.port),
        flagged: bitcoinPool(daemon.port, { networkHashFromDiff: true })
    };
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        await daemon.close();
    }
    for (const name of ['hybrid', 'flagged']) {
        assert.equal(configs[name].coin.blockTime, undefined, name);
        assert.equal(configs[name].blockRefreshInterval, 5000, name);
    }
    assert.ok(!daemon.calls.includes('getblock'));
    assert.equal(
        logger.lines.filter(
            (l) => l.startsWith('warning') && l.includes('PoS/PoW')
        ).length,
        2
    );
});

test('a daemon that is not there leaves the defaults and says so', async () => {
    const gone = await startDaemon(bitcoinChain(5));
    await gone.close();
    const logger = captureLogger();
    const configs: any = {
        testcoin: bitcoinPool(gone.port, {}, { blockRefreshInterval: 'auto' })
    };
    await resolveAutoSettings(configs, logger);
    const pool = configs.testcoin;
    assert.equal(pool.coin.blockTime, undefined);
    assert.equal(pool.coin.getInfo, undefined);
    assert.equal(pool.p2p.port, undefined);
    assert.equal(pool.p2p.host, '127.0.0.1');
    assert.equal(pool.blockRefreshInterval, 5000);
    assert.equal(
        logger.lines.filter((l) => l.includes('Daemon not reachable')).length,
        1,
        logger.lines.join('\n')
    );
});

test(
    'a daemon that stops in the middle of its answer is like one that is not there',
    { timeout: 5000 },
    async () => {
        const server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Length': 999 }).write('{"res');
            setTimeout(() => req.socket.destroy(), 5);
        });
        await new Promise<void>((resolve) =>
            server.listen(0, '127.0.0.1', () => resolve())
        );
        server.unref(); // so that a question without an end fails the test
        const logger = captureLogger();
        const configs: any = {
            testcoin: bitcoinPool((server.address() as any).port)
        };
        await resolveAutoSettings(configs, logger);
        server.close();
        assert.equal(configs.testcoin.coin.blockTime, undefined);
        assert.ok(logger.lines.some((l) => l.includes('the answer broke off')));
    }
);

test('of several daemons the first that tells its height is asked; p2p stays with the first', async () => {
    const gone = await startDaemon(bitcoinChain(5));
    await gone.close();
    const loading = await startDaemon(() => {
        throw Object.assign(new Error('Loading block index...'), { code: -28 });
    });
    const good = await startDaemon(bitcoinChain(7));
    const spare = await startDaemon(bitcoinChain(9));
    const logger = captureLogger();
    const configs: any = { testcoin: bitcoinPool(gone.port) };
    const [first] = configs.testcoin.daemons;
    configs.testcoin.daemons = [
        { ...first, host: 'localhost' },
        ...[loading, good, spare].map(({ port }) => ({ ...first, port }))
    ];
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        for (const daemon of [loading, good, spare]) await daemon.close();
    }
    assert.equal(configs.testcoin.coin.blockTime, 7);
    assert.deepEqual(configs.testcoin.p2p, {
        enabled: true,
        disableTransactions: true,
        host: 'localhost',
        port: 9401
    });
    assert.deepEqual(spare.calls, []);
    assert.ok(!logger.lines.some((l) => l.startsWith('warning')));
});

test('an Ethash pool: measured block time, its own polling default', async () => {
    const daemon = await startDaemon((method, params) => {
        if (method === 'eth_blockNumber') return '0x' + TIP.toString(16);
        if (method === 'eth_getBlockByNumber')
            return {
                timestamp:
                    '0x' + (T0 + parseInt(params[0], 16) * 13).toString(16)
            };
        throw notFound();
    });
    const logger = captureLogger();
    const configs: any = {
        etc: {
            coin: { name: 'etc', algorithm: 'etchash' },
            daemons: [{ host: '127.0.0.1', port: daemon.port }],
            blockRefreshInterval: 'auto'
        }
    };
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        await daemon.close();
    }
    assert.equal(configs.etc.coin.blockTime, 13);
    assert.ok(!('blockRefreshInterval' in configs.etc));
    assert.equal(configs.etc.coin.getInfo, undefined);
});

test('an error on the way is logged, and the master still goes on', async () => {
    // getpeerinfo fails with an ordinary RPC error while the p2p port is sought
    const daemon = await startDaemon((method, params) => {
        if (method === 'getpeerinfo')
            throw Object.assign(new Error('busy'), { code: -1 });
        if (method === 'getnetworkinfo') return { localaddresses: [] };
        return bitcoinChain(30)(method, params);
    });
    const logger = captureLogger();
    const configs: any = {
        testcoin: bitcoinPool(daemon.port),
        broken: { daemons: [] } // no coin at all
    };
    try {
        await resolveAutoSettings(configs, logger);
    } finally {
        await daemon.close();
    }
    const pool = configs.testcoin;
    assert.equal(pool.coin.blockTime, 30);
    assert.equal(pool.coin.getInfo, false);
    assert.equal(pool.p2p.port, undefined);
    assert.equal(pool.blockRefreshInterval, 5000);
    assert.ok(
        logger.lines.some(
            (l) =>
                l.startsWith('warning') && l.includes('stopped at getpeerinfo')
        ),
        logger.lines.join('\n')
    );
    assert.ok(
        logger.lines.some(
            (l) =>
                l.startsWith('error') &&
                l.includes('broken') &&
                l.includes('failed')
        ),
        logger.lines.join('\n')
    );
});
