import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { SMTPStream } from '../src/smtp-stream.js';

describe('SMTPStream', () => {
    it('should emit commands', (t, done) => {
        let stream: any = new SMTPStream();

        let expecting = [Buffer.from([0x43, 0x4d, 0x44, 0x31]), Buffer.from([0x43, 0x4d, 0x44, 0x32]), Buffer.from([0x43, 0x4d, 0x44, 0x33])];

        stream.oncommand = (cmd: any, cb: any) => {
            assert.deepStrictEqual(cmd, expecting.shift());
            if (cb) {
                return cb();
            } else {
                return done();
            }
        };

        stream.end('CMD1\r\nCMD2\r\nCMD3');
    });

    it('should start data stream', (t, done) => {
        let stream: any = new SMTPStream();

        let expecting = ['DATA', 'QUIT'];

        stream.oncommand = (cmd: any, cb: any) => {
            cmd = cmd.toString();
            assert.deepStrictEqual(cmd, expecting.shift());

            let datastream: any;
            let output = '';
            if (cmd === 'DATA') {
                datastream = stream.startDataMode();
                datastream.on('data', (chunk: Buffer) => {
                    output += chunk.toString();
                });
                datastream.on('end', () => {
                    assert.strictEqual(output, 'test1\r\n.test2\r\n.test3\r\n');
                    stream.continue();
                });
            }

            if (cb) {
                return cb();
            } else {
                return done();
            }
        };

        stream.end('DATA\r\ntest1\r\n..test2\r\n.test3\r\n.\r\nQUIT');
    });

    it('should set sizeExceeded in real time while receiving data', (t, done) => {
        let stream: any = new SMTPStream();

        stream.oncommand = (cmd: any, cb: any) => {
            cmd = cmd.toString();

            let datastream: any;
            if (cmd === 'DATA') {
                datastream = stream.startDataMode(1024); // 1kB limit

                assert.strictEqual(datastream.sizeExceeded, false);
                assert.strictEqual(datastream.byteLength, 0);

                let exceededDuringTransfer = false;
                datastream.on('data', () => {
                    if (datastream.sizeExceeded) {
                        exceededDuringTransfer = true;
                    }
                });
                datastream.on('end', () => {
                    assert.strictEqual(exceededDuringTransfer, true);
                    assert.strictEqual(datastream.sizeExceeded, true);
                    assert.ok(datastream.byteLength > 1024, 'expected byteLength to be above 1024, got ' + datastream.byteLength);
                    stream.continue();
                });
            }

            if (cb) {
                return cb();
            } else {
                return done();
            }
        };

        stream.write('DATA\r\n');
        // exceed the 1kB limit several times over in separate chunks
        for (let i = 0; i < 8; i++) {
            stream.write(Buffer.alloc(1024, 0x62)); // 1kB of "b"
        }
        stream.end('\r\n.\r\nQUIT');
    });

    it('should not overflow the stack on heavily pipelined commands', (t, done) => {
        let stream: any = new SMTPStream();

        let count = 0;
        let total = 100000;

        stream.oncommand = (cmd: any, cb: any) => {
            assert.strictEqual(cmd.toString(), 'NOOP');
            count++;
            // complete every command synchronously
            cb();
        };

        stream.on('error', done);

        stream.on('finish', () => {
            assert.strictEqual(count, total);
            done();
        });

        stream.end('NOOP\r\n'.repeat(total));
    });

    it('should not get stuck when a command handler throws', () => {
        let stream: any = new SMTPStream();

        let seen: string[] = [];
        let thrown = false;
        let continuation: any;

        stream.oncommand = (cmd: any, cb: any) => {
            cmd = cmd.toString();
            seen.push(cmd);
            if (cmd === 'BOOM') {
                continuation = cb;
                throw new Error('handler failed');
            }
            if (cb) {
                return cb();
            }
        };

        try {
            stream.write('BOOM\r\nNOOP\r\nQUIT\r\n');
        } catch {
            thrown = true;
        }

        assert.strictEqual(thrown, true);
        assert.deepStrictEqual(seen, ['BOOM']);

        // the parser must still accept the continuation, otherwise the connection
        // would hang until the socket times out
        continuation();
        assert.deepStrictEqual(seen, ['BOOM', 'NOOP', 'QUIT']);
    });

    // Feeds the wire bytes through a parser in DATA mode, in the given pieces, followed
    // by commands; returns the message body, the data stream and the commands seen
    const runData = async (pieces: Buffer[], maxBytes: number, slowReader = false) => {
        let parser = new SMTPStream();
        let commands: string[] = [];
        parser.oncommand = (command, next) => {
            commands.push(command.toString());
            next?.();
        };
        let stream = parser.startDataMode(maxBytes);
        let chunks: Buffer[] = [];
        if (slowReader) {
            // a reader that lets the data stream fill up forces the drain path
            stream.on('readable', () =>
                setImmediate(() => {
                    let chunk: Buffer | null;
                    while ((chunk = stream.read() as Buffer | null) !== null) {
                        chunks.push(chunk);
                    }
                })
            );
        } else {
            stream.on('data', chunk => chunks.push(chunk));
        }
        stream.once('end', () => parser.continue());
        let finished = once(parser, 'finish');
        for (let piece of pieces.slice(0, -1)) {
            parser.write(piece);
        }
        parser.end(pieces[pieces.length - 1]);
        await finished;
        return { body: Buffer.concat(chunks), stream, commands };
    };

    it('preserves DATA framing at every split in a message followed by a command', async () => {
        const wire = Buffer.from('..\r\n\x00.Binary\xff\r\n...abc\r\n\r\n..\r\n.\r\nQUIT\r\n', 'latin1');
        const expected = Buffer.from('.\r\n\x00.Binary\xff\r\n..abc\r\n\r\n.\r\n', 'latin1');

        for (let split = 1; split < wire.length; split++) {
            let { body, stream, commands } = await runData([wire.subarray(0, split), wire.subarray(split)], expected.length - 1);
            assert.deepStrictEqual(body, expected, `split at byte ${split}`);
            assert.strictEqual(stream.byteLength, expected.length);
            assert.strictEqual(stream.sizeExceeded, true);
            assert.deepStrictEqual(commands, ['QUIT']);
        }
    });

    it('does not unstuff dots after a bare LF', async () => {
        const wire = Buffer.from('one\n..two\r\nthree\r\n..four\r\n.\r\nQUIT\r\n', 'latin1');
        const expected = Buffer.from('one\n..two\r\nthree\r\n.four\r\n', 'latin1');

        for (let split = 1; split < wire.length; split++) {
            let { body, stream, commands } = await runData([wire.subarray(0, split), wire.subarray(split)], expected.length);
            assert.deepStrictEqual(body, expected, `split at byte ${split}`);
            assert.strictEqual(stream.byteLength, expected.length);
            assert.strictEqual(stream.sizeExceeded, false);
            assert.deepStrictEqual(commands, ['QUIT']);
        }
    });

    it('unstuffs a chunk with more escape dots than are handled synchronously, with and without back pressure', async () => {
        const lines = 2500;
        const wire = Buffer.from('..line\r\n'.repeat(lines) + '.\r\nQUIT\r\n');
        const expected = Buffer.from('.line\r\n'.repeat(lines));

        for (const slowReader of [false, true]) {
            let { body, stream, commands } = await runData([wire], expected.length, slowReader);
            assert.deepStrictEqual(body, expected, `slow reader: ${slowReader}`);
            assert.strictEqual(stream.byteLength, expected.length);
            assert.strictEqual(stream.sizeExceeded, false);
            assert.deepStrictEqual(commands, ['QUIT']);
        }
    });

    // How the payload is split across TCP segments is under the sender's control and
    // must never change the message the application receives. Every case below writes
    // "DATA\r\n" first and then the listed chunks, the last one through end()
    [
        {
            title: 'a dot-stuffed first line arriving as its own chunk',
            chunks: ['..', '\r\nMAIL FROM:<a@b.c>\r\n.\r\nQUIT'],
            // the leading ".." is content (a single dot), not the end of DATA, so the
            // commands behind it stay part of the body instead of being executed
            expected: '.\r\nMAIL FROM:<a@b.c>\r\n'
        },
        {
            title: 'dot-stuffing split across two chunks',
            // wire "...." is a single dot-stuffed line of "..."
            chunks: ['..', '..', '\r\n.\r\nQUIT'],
            expected: '...\r\n'
        },
        {
            title: 'an empty message with a chunk-split terminator',
            chunks: ['.', '\r\nQUIT'],
            expected: ''
        },
        {
            title: 'a message in one chunk',
            chunks: ['Subject: test\r\n\r\nHello\r\n.\r\nQUIT'],
            expected: 'Subject: test\r\n\r\nHello\r\n'
        },
        {
            title: 'a message whose terminator is split',
            chunks: ['Subject: test\r\n\r\nHello\r\n.\r', '\nQUIT'],
            expected: 'Subject: test\r\n\r\nHello\r\n'
        },
        {
            title: 'a message whose last line is split',
            chunks: ['Subject: test\r\n\r\nHello', '\r\n.\r\nQUIT'],
            expected: 'Subject: test\r\n\r\nHello\r\n'
        },
        {
            title: 'a message delivered byte by byte',
            chunks: 'Subject: test\r\n\r\nHello\r\n.\r\nQUIT'.split(''),
            expected: 'Subject: test\r\n\r\nHello\r\n'
        }
    ].forEach(({ title, chunks, expected }) => {
        it('should read ' + title, (t, done) => {
            let stream: any = new SMTPStream();

            let expecting = ['DATA', 'QUIT'];

            stream.oncommand = (cmd: any, cb: any) => {
                cmd = cmd.toString();
                assert.deepStrictEqual(cmd, expecting.shift());

                let output = '';
                if (cmd === 'DATA') {
                    let datastream = stream.startDataMode();
                    datastream.on('data', (chunk: Buffer) => {
                        output += chunk.toString();
                    });
                    datastream.on('end', () => {
                        assert.strictEqual(output, expected);
                        assert.strictEqual(stream.dataBytes, expected.length);
                        stream.continue();
                    });
                }

                if (cb) {
                    return cb();
                } else {
                    return done();
                }
            };

            stream.write('DATA\r\n');
            chunks.forEach((chunk, i) => (i === chunks.length - 1 ? stream.end(chunk) : stream.write(chunk)));
        });
    });
});
