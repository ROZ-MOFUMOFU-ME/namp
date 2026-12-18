import net from 'node:net';
import { after } from 'node:test';

import { listenDualStack } from '../../src/netUtil.ts';

/*
 * The test files run side by side, and one that met another's server on its
 * port waited for an answer for ever. So a port comes from the system, and a
 * server of ours listens on it where the server that asks for the port will:
 * on every address (IPv4 and IPv6), as the pool does, or on the host given.
 * When a server of this process is told to listen there, it is given our
 * listening socket (`listen(handle)`), so the port is not free at any time in
 * between. A listen() that asks for another host, for IPv6 only or with a
 * signal could not have what it asks for: it fails. Ours closes what comes to
 * it before.
 */
const held = new Map<number, { holder: net.Server; host: string }>();

/** Where a listen() asks to listen: '*' for every address, IPv4 and IPv6. */
function hostOf(args: any[]) {
    const [first, second] = args;
    const options = typeof first === 'object' && first !== null ? first : {};
    const host =
        first === options
            ? options.host
            : typeof second === 'string'
              ? second
              : undefined;
    if (options.ipv6Only) return `${host} (IPv6 only)`;
    return !host || host === '::' ? '*' : host; // '0.0.0.0' is IPv4 only
}

const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (this: net.Server, ...args: any[]) {
    const [first] = args;
    const port = Number(
        typeof first === 'object' && first !== null ? first.port : first
    );
    const entry = held.get(port);
    if (!entry || entry.holder === this)
        return (listen as any).apply(this, args);
    const host = hostOf(args);
    if (host !== entry.host || first?.signal)
        throw new Error(
            `port ${port} is held for ${entry.host}, and listen() asks for ${host}` +
                (first?.signal ? ' with a signal' : '')
        );
    held.delete(port);
    entry.holder.ref(); // the socket keeps the test file running, as any server's
    const done = args[args.length - 1];
    try {
        return typeof done === 'function'
            ? (listen as any).call(this, entry.holder, done)
            : (listen as any).call(this, entry.holder);
    } catch (error) {
        // this server listens already: ours keeps the port
        entry.holder.unref();
        held.set(port, entry);
        throw error;
    }
} as typeof listen;

// Those that no server took
after(() => {
    for (const { holder } of held.values()) holder.close();
    held.clear();
});

/**
 * A port for a server of this process that will listen on every address, or
 * on `host`: nothing else can take it before.
 */
export async function freePort(host?: string): Promise<number> {
    const holder = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
        if (host === undefined) listenDualStack(holder, 0, resolve, reject);
        else holder.once('error', reject).listen(0, host, resolve);
    });
    holder.unref(); // the test file ends also when nobody took the port
    const { port } = holder.address() as net.AddressInfo;
    held.set(port, { holder, host: hostOf([0, host]) });
    return port;
}
