import { EventEmitter } from 'events';
import net from 'net';

class CliListener extends EventEmitter {
    [key: string]: any;

    constructor(port: number) {
        super();
        const _this = this;

        const emitLog = function (text: string) {
            _this.emit('log', text);
        };

        this.start = function () {
            net.createServer(function (c) {
                let data = '';
                c.on('data', function (d) {
                    data += d;
                    if (data.slice(-1) !== '\n') return;
                    // This runs in the master: what is thrown here ends the
                    // whole pool.
                    try {
                        const message = JSON.parse(data);
                        _this.emit(
                            'command',
                            message.command,
                            message.params || [],
                            message.options || {},
                            function (reply: string) {
                                c.end(reply);
                            }
                        );
                    } catch (e: any) {
                        emitLog(
                            'CLI command failed (' +
                                e.message +
                                '): ' +
                                data.trim().slice(0, 200)
                        );
                        c.end('failed: ' + e.message);
                    }
                });
                c.on('error', function () {});
            }).listen(port, '127.0.0.1', function () {
                emitLog('CLI listening on port ' + port);
            });
        };
    }
}

export default CliListener;
