import net from 'net';
import crypto from 'crypto';
import events from 'events';

import * as util from './util.ts';

//Example of p2p in node from TheSeven: http://paste.pm/e54.js

const fixedLenStringBuffer = function (s: string, len: number): Buffer {
    const buff = Buffer.alloc(len);
    buff.fill(0);
    buff.write(s);
    return buff;
};

const commandStringBuffer = function (s: string): Buffer {
    return fixedLenStringBuffer(s, 12);
};

/* Reads a set amount of bytes from a flowing stream, argument descriptions:
   - stream to read from, must have data emitter
   - amount of bytes to read
   - preRead argument can be used to set start with an existing data buffer
   - callback returns 1) data buffer and 2) lopped/over-read data */
const readFlowingBytes = function (
    stream: any,
    amount: number,
    preRead: Buffer | null,
    callback: (data: Buffer, lopped: Buffer | null) => void
): void {
    let buff = preRead ? preRead : Buffer.alloc(0);

    const readData = function (data: Buffer): void {
        buff = Buffer.concat([buff, data]);
        if (buff.length >= amount) {
            const returnData = buff.slice(0, amount);
            const lopped = buff.length > amount ? buff.slice(amount) : null;
            callback(returnData, lopped);
        } else stream.once('data', readData);
    };

    readData(Buffer.alloc(0));
};

class Peer extends events.EventEmitter {
    [key: string]: any;

    constructor(options: any) {
        super();
        const _this = this;
        let client: any;
        const magic = Buffer.from(
            options.testnet
                ? options.coin.peerMagicTestnet
                : options.coin.peerMagic,
            'hex'
        );
        const magicInt = magic.readUInt32LE(0);
        let verack = false;
        // A refused or failed connection is tried again every RETRY_MS (a restarting or full
        // daemon); only the first failure of a run is reported. stop() ends it.
        const RETRY_MS =
            Number(options.p2p.retryMs) > 0
                ? Number(options.p2p.retryMs)
                : 30000;
        let failing = false;
        let stopped = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;

        //https://en.bitcoin.it/wiki/Protocol_specification#Inventory_Vectors
        const invCodes = {
            error: 0,
            tx: 1,
            block: 2
        };

        const networkServices = Buffer.from('0100000000000000', 'hex'); //NODE_NETWORK services (value 1 packed as uint64)
        const emptyNetAddress = Buffer.from(
            '010000000000000000000000000000000000ffff000000000000',
            'hex'
        );
        const userAgent = util.varStringBuffer('/node-stratum/');
        const blockStartHeight = Buffer.from('00000000', 'hex'); //block start_height, can be empty

        //If protocol version is new enough, add do not relay transactions flag byte, outlined in BIP37
        //https://github.com/bitcoin/bips/blob/master/bip-0037.mediawiki#extensions-to-existing-messages
        const relayTransactions =
            options.p2p.disableTransactions === true
                ? Buffer.from([false] as any)
                : Buffer.from([]);

        const commands = {
            version: commandStringBuffer('version'),
            inv: commandStringBuffer('inv'),
            verack: commandStringBuffer('verack'),
            addr: commandStringBuffer('addr'),
            getblocks: commandStringBuffer('getblocks')
        };

        (function init() {
            Connect();
        })();

        /** Close the connection and stop trying again (the pool is stopping). */
        _this.stop = function () {
            stopped = true;
            clearTimeout(retryTimer);
            if (client) client.destroy();
        };

        function Connect() {
            if (stopped) return;
            let errored = false;
            client = net.connect(
                {
                    host: options.p2p.host,
                    port: options.p2p.port
                },
                function () {
                    SendVersion();
                }
            );
            client.on('close', function () {
                if (stopped) return;
                if (verack) {
                    _this.emit('disconnected');
                    verack = false;
                    Connect();
                    return;
                }
                // Refused, failed, or closed before the handshake: before 2026-12-09 the pool gave
                // p2p up here until it restarted, so a daemon restart left it without block notices.
                if (!failing) {
                    failing = true;
                    if (!errored) _this.emit('connectionRejected');
                    _this.emit('retrying', RETRY_MS);
                }
                retryTimer = setTimeout(Connect, RETRY_MS);
                retryTimer.unref();
            });
            client.on('error', function (e: any) {
                errored = true;
                if (failing) return;
                if (e.code === 'ECONNREFUSED')
                    _this.emit('connectionFailed', e);
                else _this.emit('socketError', e);
            });

            SetupMessageParser(client);
        }

        function SetupMessageParser(client: any) {
            const beginReadingMessage = function (preRead: Buffer | null) {
                readFlowingBytes(
                    client,
                    24,
                    preRead,
                    function (header: Buffer, lopped: Buffer | null) {
                        const msgMagic = header.readUInt32LE(0);
                        if (msgMagic !== magicInt) {
                            _this.emit('error', 'bad magic number from peer');
                            while (
                                header.readUInt32LE(0) !== magicInt &&
                                header.length >= 4
                            ) {
                                header = header.slice(1);
                            }
                            if (header.readUInt32LE(0) === magicInt) {
                                beginReadingMessage(header);
                            } else {
                                beginReadingMessage(Buffer.alloc(0));
                            }
                            return;
                        }
                        const msgCommand = header.slice(4, 16).toString();
                        const msgLength = header.readUInt32LE(16);
                        const msgChecksum = header.readUInt32LE(20);
                        readFlowingBytes(
                            client,
                            msgLength,
                            lopped,
                            function (payload: Buffer, lopped: Buffer | null) {
                                if (
                                    util.sha256d(payload).readUInt32LE(0) !==
                                    msgChecksum
                                ) {
                                    _this.emit(
                                        'error',
                                        'bad payload - failed checksum'
                                    );
                                    beginReadingMessage(null);
                                    return;
                                }
                                HandleMessage(msgCommand, payload);
                                beginReadingMessage(lopped);
                            }
                        );
                    }
                );
            };

            beginReadingMessage(null);
        }

        //Parsing inv message https://en.bitcoin.it/wiki/Protocol_specification#inv
        function HandleInv(payload: Buffer) {
            //sloppy varint decoding
            let count = payload.readUInt8(0);
            payload = payload.slice(1);
            if (count >= 0xfd) {
                count = payload.readUInt16LE(0);
                payload = payload.slice(2);
            }
            while (count--) {
                switch (payload.readUInt32LE(0)) {
                    case invCodes.error:
                        break;
                    case invCodes.tx: {
                        // const tx = payload.slice(4, 36).toString('hex'); // Removed as unused
                        break;
                    }
                    case invCodes.block: {
                        const block = payload.slice(4, 36).toString('hex');
                        _this.emit('blockFound', block);
                        break;
                    }
                }
                payload = payload.slice(36);
            }
        }

        function HandleMessage(command: string, payload: Buffer) {
            _this.emit('peerMessage', { command, payload });
            switch (command) {
                case commands.inv.toString():
                    HandleInv(payload);
                    break;
                case commands.verack.toString():
                    if (!verack) {
                        verack = true;
                        failing = false;
                        _this.emit('connected');
                    }
                    break;
                case commands.version.toString():
                    SendMessage(commands.verack, Buffer.alloc(0));
                    break;
                default:
                    break;
            }
        }

        //Message structure defined at: https://en.bitcoin.it/wiki/Protocol_specification#Message_structure
        function SendMessage(command: Buffer, payload: Buffer) {
            const message = Buffer.concat([
                magic,
                command,
                util.packUInt32LE(payload.length),
                util.sha256d(payload).slice(0, 4),
                payload
            ]);
            client.write(message);
            _this.emit('sentMessage', message);
        }

        function SendVersion() {
            const payload = Buffer.concat([
                util.packUInt32LE(options.protocolVersion),
                networkServices,
                util.packInt64LE((Date.now() / 1000) | 0),
                emptyNetAddress, //addr_recv, can be empty
                emptyNetAddress, //addr_from, can be empty
                crypto.randomBytes(8), //nonce, random unique ID
                userAgent,
                blockStartHeight,
                relayTransactions
            ]);
            SendMessage(commands.version, payload);
        }
    }
}

export default Peer;
