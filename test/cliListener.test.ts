import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import CliListener from '../src/cliListener.ts';
import { addressFromEx } from '../src/util.ts';
import { freePort } from './helpers/freePort.ts';

const servers: net.Server[] = [];
const { createServer } = net;
(net as any).createServer = (...args: any[]) => {
    const server = (createServer as any)(...args);
    servers.push(server);
    return server;
};
after(() => servers.forEach((server) => server.close()));

/** What the listener says to a line. */
const say = (port: number, line: string) =>
    new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let reply = '';
        socket.on('data', (d) => (reply += d));
        socket.on('close', () => resolve(reply));
        socket.on('error', reject);
        socket.write(line);
    });

test('a CLI line that nobody can take costs its connection only', async () => {
    const port = await freePort('127.0.0.1');
    const listener: any = new (CliListener as any)(port);
    const logs: string[] = [];
    const started = new Promise<void>((resolve) =>
        listener.on('log', (text: string) => {
            logs.push(text);
            if (text.startsWith('CLI listening')) resolve();
        })
    );
    listener.on(
        'command',
        (command: any, params: any, options: any, reply: any) => {
            if (command === 'boom') throw new Error('no such switch');
            reply(JSON.stringify([command, params, options]));
        }
    );
    listener.start();
    await started;
    for (const line of ['no json', 'null', '{"command":"boom"}'])
        assert.match(await say(port, line + '\n'), /^failed: /, line);
    assert.equal(logs.filter((l) => l.includes('command failed')).length, 3);
    assert.equal(
        await say(port, '{"command":"blocknotify","params":["coin","hash"]}\n'),
        '["blocknotify",["coin","hash"],{}]'
    );
    assert.equal(await say(port, '{"command":"x"}\n'), '["x",[],{}]');
});

test('the address of a key hash has one checksum', () => {
    assert.equal(
        addressFromEx(
            '1111111111111111111114oLvT2',
            '62e907b15cbf27d5425399ebf6f0fb50ebb88f18'
        ),
        '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'
    );
});
