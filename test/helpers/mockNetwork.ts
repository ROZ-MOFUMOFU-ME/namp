import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

import { sha256d } from '../../src/util.ts';

/*
 * A chain, coin daemons on it, and a miner: for tests with several daemons.
 * The daemons speak JSON-RPC (single and batch) and enough p2p for a pool,
 * can go down, hang, load their index or fall behind, and come back on the
 * same ports. The target is easy: every share is a block.
 */

export const HOST = '127.0.0.1';
export const MAGIC = 'fabfb5da';
export const ADDRESS = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
export const SHARE_DIFF = 1e-6; // of the port that a Miner connects to

export const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(what: string, check: () => unknown, limit = 5000) {
    const end = Date.now() + limit;
    while (!check()) {
        if (Date.now() > end)
            throw new Error(`did not come in ${limit} ms: ${what}`);
        await sleep(5);
    }
}

/** What the promise gives, or an error when that does not come in time. */
export function within<T>(
    what: string,
    promise: Promise<T>,
    limit = 5000
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => reject(new Error(`did not come in ${limit} ms: ${what}`)),
            limit
        );
    });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const randomHash = () => crypto.randomBytes(32).toString('hex');

export class Chain {
    daemons: MockDaemon[] = [];
    genesis = randomHash();
    blocks: Array<{ height: number; hash: string }> = [];

    constructor(height = 1000) {
        this.blocks.push({ height, hash: randomHash() });
    }
    get tip() {
        return this.blocks.at(-1)!;
    }
    /** New blocks; every daemon that follows the chain gets them. */
    grow(count = 1, hash?: string) {
        for (let i = 0; i < count; i++) {
            this.blocks.push({
                height: this.tip.height + 1,
                hash: hash ?? randomHash()
            });
            for (const daemon of this.daemons)
                if (daemon.follows) daemon.learn();
        }
    }
}

type Mode = 'ok' | 'hang' | 'loading' | 'notemplate' | '401' | 'html' | 'cut';

const failure = (code: number, message: string) => ({
    __error: { code, message }
});

export class MockDaemon {
    chain: Chain;
    at: number; // how far on the chain
    follows = true;
    mode: Mode = 'ok';
    rpcPort = 0; // set by the first up(), and kept
    p2pPort = 0;
    calls: string[] = [];
    own = new Map<string, string>(); // blocks handed in: hash -> coinbase tx
    peers = new Set<net.Socket>(); // p2p connections
    /** Answers instead of the usual ones, by method; undefined: the usual one after all. */
    answers: Record<string, (params: any[]) => any> = {};
    /** To wait for before an answer. */
    hold?: (method: string) => Promise<unknown> | undefined;
    /** It does what this method asks for, and its answer is lost. */
    lose?: string;
    private sockets = new Set<net.Socket>();
    private servers: net.Server[] = [];

    constructor(chain: Chain) {
        this.chain = chain;
        this.at = chain.blocks.length - 1;
        chain.daemons.push(this);
    }
    get tip() {
        return this.chain.blocks[this.at];
    }
    /** Gets the newest block, and announces it over p2p. */
    learn() {
        this.at = this.chain.blocks.length - 1;
        if (this.mode === 'hang') return;
        const inv = Buffer.alloc(37);
        inv[0] = 1;
        inv.writeUInt32LE(2, 1);
        Buffer.from(this.tip.hash, 'hex').copy(inv, 5);
        for (const peer of this.peers) peer.write(message('inv', inv));
    }
    count(method: string) {
        return this.calls.filter((m) => m === method).length;
    }

    async up() {
        const rpc = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => (body += chunk));
            req.on('end', () => void this.serve(JSON.parse(body), res));
        });
        const p2p = net.createServer((socket) => {
            socket.on('error', () => {});
            socket.on('close', () => this.peers.delete(socket));
            socket.once('data', () => {
                if (this.mode === 'hang') return;
                socket.write(message('verack', Buffer.alloc(0)));
                this.peers.add(socket);
            });
        });
        this.rpcPort = await this.listen(rpc, this.rpcPort);
        this.p2pPort = await this.listen(p2p, this.p2pPort);
        return this;
    }
    private async listen(server: net.Server, port: number) {
        server.on('connection', (socket: net.Socket) => {
            this.sockets.add(socket);
            socket.on('close', () => this.sockets.delete(socket));
        });
        await new Promise<void>((resolve, reject) =>
            server.once('error', reject).listen(port, HOST, resolve)
        );
        this.servers.push(server);
        return (server.address() as net.AddressInfo).port;
    }
    async down() {
        const closed = this.servers
            .splice(0)
            .map((s) => new Promise((resolve) => s.close(resolve)));
        for (const socket of this.sockets) socket.destroy();
        await Promise.all(closed);
    }

    async serve(asked: any, res: http.ServerResponse) {
        const list = Array.isArray(asked) ? asked : [asked];
        this.calls.push(...list.map((call) => call.method));
        if (this.mode === 'hang') return;
        if (this.mode === '401') return void res.writeHead(401).end();
        if (this.mode === 'html')
            return void res.writeHead(502).end('<html>Bad Gateway</html>');
        if (this.mode === 'cut') {
            res.writeHead(200, { 'Content-Length': 999 }).write('{"result":');
            return void setTimeout(() => res.destroy(), 5);
        }
        await this.hold?.(list[0].method);
        if (res.destroyed) return; // the one who asked has given up: it is not done
        const said = list.map(({ id, method, params }) => {
            let result = this.answers[method]?.(params);
            if (this.mode === 'loading')
                result = failure(-28, 'Loading block index...');
            else if (result === undefined) result = this.answer(method, params);
            return result?.__error
                ? { id, result: null, error: result.__error }
                : { id, result: result ?? null, error: null };
        });
        if (this.lose === list[0].method) return void res.destroy();
        res.end(JSON.stringify(Array.isArray(asked) ? said : said[0]));
    }
    private answer(method: string, params: any[]): any {
        switch (method) {
            case 'getnetworkinfo':
                return { protocolversion: 70016, connections: 8 };
            case 'validateaddress':
                return { isvalid: params[0] === ADDRESS, address: params[0] };
            case 'getdifficulty':
                return 1e-9;
            case 'getmininginfo':
                return { difficulty: 1e-9, networkhashps: 1, chain: 'main' };
            case 'getnetworkhashps':
                return 1;
            case 'getblockcount':
                return this.tip.height;
            case 'getblockhash':
                return params[0] === 0
                    ? this.chain.genesis
                    : failure(-8, 'Block height out of range');
            case 'getblocktemplate':
                if (this.mode === 'notemplate')
                    return failure(-9, 'not connected!');
                return {
                    version: 0x20000000,
                    previousblockhash: this.tip.hash,
                    transactions: [],
                    coinbasevalue: 5000000000,
                    target: '7fffff' + '0'.repeat(58),
                    bits: '207fffff',
                    height: this.tip.height + 1,
                    curtime: Math.floor(Date.now() / 1000) - 5
                };
            case 'submitblock': {
                // Without arguments: the question at the pool's start
                if (!params.length) return failure(-1, 'submitblock "hexdata"');
                const header = Buffer.from(params[0], 'hex').subarray(0, 80);
                const hash = sha256d(header).reverse().toString('hex');
                const known = this.chain.daemons.some((d) => d.own.has(hash));
                this.own.set(hash, `coinbase of ${hash.slice(0, 8)}`);
                if (!known) this.chain.grow(1, hash);
                return null;
            }
            case 'getblock':
                return this.own.has(params[0])
                    ? { hash: params[0], tx: [this.own.get(params[0])] }
                    : failure(-5, 'Block not found');
            default:
                return failure(-32601, 'Method not found');
        }
    }
}

function message(command: string, payload: Buffer) {
    const head = Buffer.alloc(24);
    Buffer.from(MAGIC, 'hex').copy(head);
    head.write(command, 4);
    head.writeUInt32LE(payload.length, 16);
    sha256d(payload).copy(head, 20, 0, 4);
    return Buffer.concat([head, payload]);
}

/** A stratum miner that solves the job it has (sha256d, no transactions). */
export class Miner {
    socket: net.Socket;
    closed = false;
    job: any;
    private extraNonce1 = '';
    private solutions = 0;
    private nextId = 1;
    private pending = new Map<
        number,
        { resolve: (answer: any) => void; reject: (error: Error) => void }
    >();

    constructor(port: number) {
        this.socket = net.connect(port, HOST);
        this.socket.on('error', () => {}); // 'close' follows
        this.socket.on('close', () => {
            this.closed = true;
            for (const { reject } of this.pending.values())
                reject(new Error('the pool closed the connection'));
        });
        let buffer = '';
        this.socket.on('data', (chunk) => {
            buffer += chunk;
            for (let i; (i = buffer.indexOf('\n')) >= 0;) {
                const said = JSON.parse(buffer.slice(0, i));
                buffer = buffer.slice(i + 1);
                if (said.method === 'mining.notify') this.job = said.params;
                else this.pending.get(said.id)?.resolve(said);
            }
        });
    }
    /** The pool's answer; an error when the connection ends or it does not come. */
    private ask(method: string, params: any[]): Promise<any> {
        const id = this.nextId++;
        const answer = new Promise((resolve, reject) => {
            if (this.closed)
                return reject(new Error('the pool closed the connection'));
            this.pending.set(id, { resolve, reject });
            this.socket.write(JSON.stringify({ id, method, params }) + '\n');
        });
        return within(`the answer to ${method}`, answer).finally(() =>
            this.pending.delete(id)
        );
    }
    async start() {
        const subscribed = await this.ask('mining.subscribe', ['test/1.0']);
        this.extraNonce1 = subscribed.result[1];
        await this.ask('mining.authorize', [`${ADDRESS}.rig`, 'x']);
        await until('a job', () => this.job);
        return this;
    }
    /** A solution of the job of this moment. */
    solve() {
        const [id, prev, coinb1, coinb2, , version, bits, time] = this.job;
        const extraNonce2 = (++this.solutions).toString(16).padStart(8, '0');
        const coinbase = coinb1 + this.extraNonce1 + extraNonce2 + coinb2;
        const little = (hex: string) => Buffer.from(hex, 'hex').reverse();
        const header = Buffer.concat([
            little(version),
            ...prev.match(/.{8}/g).map(little),
            sha256d(Buffer.from(coinbase, 'hex')),
            little(time),
            little(bits),
            Buffer.alloc(4)
        ]);
        for (let nonce = 0; ; nonce++) {
            header.writeUInt32LE(nonce, 76);
            const hash = sha256d(header);
            // what SHARE_DIFF asks for, which is more than the block does
            if (hash[31] !== 0 || hash[30] > 14) continue;
            return [id, extraNonce2, time, nonce.toString(16).padStart(8, '0')];
        }
    }
    async submit(solution = this.solve()) {
        const answer = await this.ask('mining.submit', [
            `${ADDRESS}.rig`,
            ...solution
        ]);
        return answer.result === true || answer.error;
    }
}
