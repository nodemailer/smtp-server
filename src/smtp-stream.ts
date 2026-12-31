import { PassThrough, Writable, type WritableOptions } from 'node:stream';
import type { SMTPServerDataStream } from './types.js';

// How many pipelined commands to dispatch synchronously before yielding to the
// event loop. Keeps a single chunk full of commands from blocking everything else
const MAX_SYNC_COMMANDS = 100;

// How many escape dots to remove from the DATA payload synchronously before yielding
const MAX_SYNC_ESCAPES = 1000;

const DOT = 0x2e;
const CR = 0x0d;
const LF = 0x0a;
const LINE_DOT = Buffer.from([LF, DOT]);

/** Options of SMTPStream, on top of the Writable stream options */
export interface SMTPStreamOptions extends WritableOptions {
    /** Max allowed length for a single command line */
    maxCommandLength?: number | undefined;
}

type Callback = (err?: Error | null) => void;

/**
 * Incoming SMTP stream parser. Detects and emits commands. If switched to
 * data mode, emits unescaped data events until final .
 */
export class SMTPStream extends Writable {
    /** How many bytes have been emitted to data stream */
    dataBytes: number;
    /** If true, the input is drained without being parsed */
    isClosed: boolean;
    _dataMode: boolean;
    _dataStream: SMTPServerDataStream | null;
    _maxBytes: number;
    _atDataStart: boolean;
    _continueCallback: (() => void) | boolean;
    _remainder: string;
    _lastBytes: Buffer | false;
    _maxCommandLength: number;

    constructor(options?: SMTPStreamOptions) {
        // init Writable
        super(options);

        // Indicates if the stream is currently in data mode
        this._dataMode = false;
        // Output stream for the current data mode
        this._dataStream = null;
        // How many bytes are allowed for a data stream
        this._maxBytes = Infinity;
        // How many bytes have been emitted to data stream
        this.dataBytes = 0;
        // True until the first payload byte of the current DATA command has been
        // consumed, either by emitting it or by stripping it as a dot-stuffing
        // escape. Only while this holds can a leading "." be an end-of-DATA
        // terminator rather than message content
        this._atDataStart = false;
        // Callback to run once data mode is finished
        this._continueCallback = false;
        // unprocessed chars from the last parsing iteration (used in command mode)
        this._remainder = '';
        // unprocessed bytes from the last parsing iteration (used in data mode)
        this._lastBytes = false;

        // Max allowed length for a single command line. 16 KB leaves room for AUTH lines
        // carrying a base64 XOAUTH2 blob with a multi-kilobyte access token
        this._maxCommandLength = (options && options.maxCommandLength) || 16 * 1024;

        this.isClosed = false;

        // once the input stream ends, flush all output without expecting the newline
        this.on('finish', () => this._flushData());
    }

    /**
     * Placeholder command handler. Override this with your own.
     */
    oncommand(_command: Buffer, _callback?: () => void): void {
        throw new Error('Command handler is not set');
    }

    /**
     * Switch to data mode and return output stream. The dots in the stream are unescaped.
     *
     * @param [maxBytes] Message size limit, sets sizeExceeded on the stream once it is exceeded
     * @returns Data stream
     */
    startDataMode(maxBytes?: number | string | null): SMTPServerDataStream {
        this._dataMode = true;
        this._maxBytes = (maxBytes && Number(maxBytes)) || Infinity;
        this.dataBytes = 0;
        this._atDataStart = true;
        let dataStream = new PassThrough() as SMTPServerDataStream;
        dataStream.byteLength = 0;
        dataStream.sizeExceeded = false;
        this._dataStream = dataStream;

        return dataStream;
    }

    /**
     * Call this once data mode is over and you have finished processing the data stream
     */
    continue(): void {
        if (typeof this._continueCallback === 'function') {
            this._continueCallback();
            this._continueCallback = false;
        } else {
            // indicate that the 'continue' was already called once the stream actually ends
            this._continueCallback = true;
        }
    }

    // PRIVATE METHODS

    /**
     * Counts emitted data bytes and keeps the byteLength/sizeExceeded
     * properties of the data stream up to date while the message is still
     * being received, so that applications can detect an oversized message
     * mid-transfer instead of only after the stream has ended
     */
    _countDataBytes(len: number): void {
        if (len) {
            // the single funnel for "payload was consumed", so the start-of-DATA
            // marker is cleared here rather than at each emit site
            this._atDataStart = false;
        }
        this.dataBytes += len;
        if (this._dataStream) {
            this._dataStream.byteLength = this.dataBytes;
            if (this.dataBytes > this._maxBytes) {
                this._dataStream.sizeExceeded = true;
            }
        }
    }

    /**
     * Drops the buffered command input and returns the error for an over-length line.
     * Applies to partial and complete lines alike, so the limit does not depend on
     * how the input was chunked
     */
    _commandTooLong(): Error {
        this._remainder = '';
        return new Error('Command line too long');
    }

    /**
     * Writable._write method.
     */
    override _write(chunk: Buffer, encoding: BufferEncoding | 'buffer', next: Callback): void {
        if (!chunk || !chunk.length) {
            return next();
        }

        let data: string;
        let pos = 0;
        let newlineRegex: RegExp;

        let called = false;
        let done: Callback = err => {
            if (called) {
                return;
            }
            called = true;
            next(err);
        };

        if (this.isClosed) {
            return done();
        }

        if (!this._dataMode) {
            newlineRegex = /\r?\n/g;
            data = this._remainder + chunk.toString('binary');

            let busy = false;
            let again = false;
            let processed = 0;

            let readLine = (): void => {
                // Command handlers may invoke the continuation callback
                // synchronously (eg. NOOP). Loop instead of recursing to
                // avoid unbounded stack growth on heavily pipelined input
                if (busy) {
                    again = true;
                    return;
                }

                busy = true;
                // NB! the loop must always leave 'busy' cleared, including when
                // a command handler throws, otherwise the parser would ignore
                // every later readLine() call and the connection would hang
                try {
                    while (true) {
                        again = false;

                        if (this.isClosed) {
                            // the connection went away while processing this chunk,
                            // do not dispatch anything that was pipelined after it
                            return done();
                        }

                        // check if the mode is not changed
                        if (this._dataMode) {
                            let buf = Buffer.from(data.slice(pos), 'binary');
                            this._remainder = '';
                            return this._write(buf, 'buffer', done);
                        }

                        // search for the next newline
                        // exec keeps count of the last match with lastIndex
                        // so it knows from where to start with the next iteration
                        let match = newlineRegex.exec(data);
                        if (!match) {
                            this._remainder = pos < data.length ? data.slice(pos) : '';
                            if (this._remainder.length > this._maxCommandLength) {
                                return done(this._commandTooLong());
                            }
                            return done();
                        }

                        let line = data.slice(pos, match.index);
                        pos += line.length + match[0].length;

                        if (line.length > this._maxCommandLength) {
                            return done(this._commandTooLong());
                        }

                        this.oncommand(Buffer.from(line, 'binary'), readLine);

                        if (!again) {
                            // the handler is asynchronous, it will re-invoke
                            // readLine through the continuation callback
                            return;
                        }

                        // the handler completed synchronously. Yield to the event
                        // loop every now and then so that a chunk full of pipelined
                        // commands can not starve other connections or block the
                        // socket from flushing the responses we already generated
                        if (++processed >= MAX_SYNC_COMMANDS) {
                            processed = 0;
                            setImmediate(readLine);
                            return;
                        }
                    }
                } finally {
                    busy = false;
                }
            };

            // start reading lines
            readLine();
        } else {
            this._feedDataStream(chunk, done);
        }
    }

    /** Finds the next DATA terminator or dot-stuffing escape. */
    _findDataDot(chunk: Buffer, limit: number): number {
        if (this._atDataStart && chunk[0] === DOT && (chunk[1] === DOT || (chunk[1] === CR && chunk[2] === LF))) {
            return 0;
        }

        for (let newline = chunk.indexOf(LINE_DOT, 1); newline !== -1 && newline + 1 < limit; newline = chunk.indexOf(LINE_DOT, newline + 2)) {
            let dot = newline + 1;
            let next = chunk[dot + 1];
            if (chunk[dot - 2] === CR && (next === DOT || (next === CR && chunk[dot + 2] === LF))) {
                return dot;
            }
        }
        return -1;
    }

    /** Processes a chunk in data mode, removing escape dots and the terminator. */
    _feedDataStream(chunk: Buffer, done: Callback): void {
        // Escape dots are handled in a loop, yielding to the event loop after
        // MAX_SYNC_ESCAPES of them so a chunk full of dot-stuffed lines can not block it
        for (let escapes = 1; ; escapes++) {
            let prefix = this._lastBytes;
            this._lastBytes = false;
            let scan = chunk;
            let prefixLength = 0;
            let dot = -1;

            if (prefix) {
                if (chunk.length <= 4) {
                    // The whole input is small enough to handle in the boundary buffer.
                    chunk = scan = Buffer.concat([prefix, chunk]);
                } else {
                    // Dots in the first two new bytes may need a lookbehind. Looking
                    // at four new bytes also covers the CRLF after either of them.
                    if (prefix.includes(DOT) || chunk[0] === DOT || chunk[1] === DOT) {
                        let boundary = Buffer.concat([prefix, chunk.subarray(0, 4)]);
                        dot = this._findDataDot(boundary, prefix.length + 2);
                        if (dot !== -1) {
                            scan = boundary;
                            prefixLength = prefix.length;
                        }
                    }
                    if (dot === -1) {
                        this._writeDataBuffer(prefix);
                    }
                }
            }

            if (dot === -1) {
                dot = this._findDataDot(scan, scan.length - 2);
            }
            if (dot !== -1) {
                let payload = scan.subarray(0, dot);
                if (scan[dot + 1] !== DOT) {
                    // The CRLF before the terminator belongs to the message.
                    this._countDataBytes(payload.length);
                    return this._endDataMode(payload, chunk.subarray(dot + 3 - prefixLength), done);
                }

                // The first dot is the escape. Once consumed, the second is message
                // content, even when it is the only byte left in this chunk. Cleared
                // here as well because _writeDataBuffer does not when payload is empty.
                this._atDataStart = false;
                this._writeDataBuffer(payload);
                if (dot < prefixLength) {
                    this._lastBytes = scan.subarray(dot + 1, prefixLength);
                } else {
                    chunk = chunk.subarray(dot + 1 - prefixLength);
                }
                if (escapes < MAX_SYNC_ESCAPES && this._dataWritable()) {
                    continue;
                }
                return this._whenDataWritable(() => setImmediate(() => this._feedDataStream(chunk, done)));
            }

            let end = Math.max(0, chunk.length - 4);
            this._lastBytes = chunk.subarray(end);
            this._writeDataBuffer(chunk.subarray(0, end));
            this._whenDataWritable(done);
            return;
        }
    }

    _writeDataBuffer(chunk: Buffer): void {
        if (chunk.length) {
            const dataStream = this._dataStream as SMTPServerDataStream;
            this._countDataBytes(chunk.length);
            if (dataStream.writable) {
                dataStream.write(chunk);
            }
        }
    }

    /** True when the data stream takes more input without waiting for a drain. */
    _dataWritable(): boolean {
        const dataStream = this._dataStream as SMTPServerDataStream;
        return !dataStream.writableNeedDrain || dataStream.destroyed;
    }

    _whenDataWritable(done: Callback): void {
        if (this._dataWritable()) {
            return done();
        }
        const dataStream = this._dataStream as SMTPServerDataStream;
        // A stream the application destroys closes without draining.
        let onDrain = (): void => {
            dataStream.removeListener('drain', onDrain);
            dataStream.removeListener('close', onDrain);
            done();
        };
        dataStream.once('drain', onDrain);
        dataStream.once('close', onDrain);
    }

    /**
     * Flushes remaining bytes
     */
    _flushData(): void {
        let line: string;
        if (this._remainder && !this.isClosed) {
            line = this._remainder;
            this._remainder = '';
            this.oncommand(Buffer.from(line, 'binary'));
        }
    }

    /**
     * Ends data mode and returns to command mode. Stream is not resumed before #continue is called
     */
    _endDataMode(chunk: Buffer | false, remainder: Buffer, callback: Callback): void {
        const dataStream = this._dataStream as SMTPServerDataStream;
        let continueNow = false;
        if (this._continueCallback === true) {
            this._continueCallback = false;
            if (dataStream.destroyed || dataStream.readableEnded) {
                // continue() came early because the stream was destroyed, it is never going
                // to emit 'end', so carry on with whatever was pipelined after the message
                continueNow = true;
            } else {
                // wait until the stream is actually over and then continue
                dataStream.once('end', () => this._write(remainder, 'buffer', callback));
            }
        } else {
            this._continueCallback = () => this._write(remainder, 'buffer', callback);
        }

        dataStream.byteLength = this.dataBytes;
        dataStream.sizeExceeded = this.dataBytes > this._maxBytes;

        if (chunk && chunk.length && dataStream.writable) {
            dataStream.end(chunk);
        } else {
            dataStream.end();
        }

        this._dataMode = false;
        this._remainder = '';
        this._dataStream = null;

        if (continueNow) {
            this._write(remainder, 'buffer', callback);
        }
    }
}
