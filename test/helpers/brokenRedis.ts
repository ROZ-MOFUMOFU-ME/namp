import net from 'node:net';

/**
 * A way to Redis that breaks off once, when the command is asked for (a name in
 * capitals, as it goes over the line): before Redis gets it, or at the answer
 * to it, the first array (or error) that comes after it.
 */
export async function brokenWay(
    redis: { host: string; port: number },
    command: string,
    written: boolean
) {
    let breaks = true;
    const sockets: net.Socket[] = [];
    const way = net.createServer((near) => {
        const far = net.connect(redis.port, redis.host);
        const end = () => [near, far].forEach((one) => one.destroy());
        let asked = '';
        let kept: string | undefined;
        sockets.push(near, far);
        for (const one of [near, far]) one.on('error', end).on('close', end);
        near.on('data', (data) => {
            asked += data;
            if (breaks && asked.includes(command)) {
                breaks = false;
                if (!written) return end();
                kept = '';
            }
            far.write(data);
        });
        far.on('data', (data) => {
            if (kept === undefined) return near.write(data);
            kept += data;
            if (/(^|\n)[*-]/.test(kept)) end();
        });
    });
    await new Promise<void>((resolve) => way.listen(0, '127.0.0.1', resolve));
    return {
        port: (way.address() as net.AddressInfo).port,
        broke: () => !breaks,
        close() {
            sockets.forEach((socket) => socket.destroy());
            way.close();
        }
    };
}
