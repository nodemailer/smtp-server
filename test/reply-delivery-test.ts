import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type net from 'node:net';
import { type RawClient, withClient } from './test-client.js';
import type { SMTPServerSession } from '../src/smtp-server.js';

// session.canReply() and the onReplied argument of the onData callback: whether the client
// gets the reply that ends its mail transaction

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const waitFor = async (check: () => boolean, ms = 3000): Promise<void> => {
    let deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error('condition not met in time');
        }
        await wait(5);
    }
};

// resolves with the first value the returned setter is called with
const deferred = <T>(): [Promise<T>, (value: T) => void] => {
    let set!: (value: T) => void;
    let promise = new Promise<T>(resolve => (set = resolve));
    return [promise, set];
};

const options = { disableReverseLookup: true, authOptional: true, hideSTARTTLS: true };

const startData = async (client: RawClient, recipients = ['rcpt@example.com'], greeting = 'EHLO'): Promise<void> => {
    assert.equal((await client.command(`${greeting} client.example.com`))!.code, 250);
    assert.equal((await client.command('MAIL FROM:<sender@example.com>'))!.code, 250);
    for (let rcpt of recipients) {
        assert.equal((await client.command(`RCPT TO:<${rcpt}>`))!.code, 250);
    }
    assert.equal((await client.command('DATA'))!.code, 354);
};

const MESSAGE = 'Subject: test\r\n\r\nHello\r\n.';

describe('Reply delivery', () => {
    it('reports a reply written to a connected client', async () => {
        let canReply: boolean | undefined;
        let [replied, setReplied] = deferred<Error | null>();
        await withClient(
            {
                ...options,
                onData(stream, session, callback) {
                    stream.resume();
                    stream.on('end', () => {
                        canReply = session.canReply!();
                        callback(null, 'Queued as 1', setReplied);
                    });
                }
            },
            async client => {
                await startData(client);
                let reply = await client.command(MESSAGE);
                assert.equal(reply!.code, 250);
                assert.match(reply!.text, /Queued as 1/);
                assert.equal(await replied, null);
            }
        );
        assert.equal(canReply, true);
    });

    it('reports a rejection reply as written too', async () => {
        let [replied, setReplied] = deferred<Error | null>();
        await withClient(
            {
                ...options,
                onData(stream, session, callback) {
                    stream.resume();
                    stream.on('end', () => {
                        let err: Error & { responseCode?: number } = new Error('Rejected');
                        err.responseCode = 550;
                        callback(err, undefined, setReplied);
                    });
                }
            },
            async client => {
                await startData(client);
                assert.equal((await client.command(MESSAGE))!.code, 550);
                assert.equal(await replied, null);
            }
        );
    });

    for (let [how, leave] of [
        ['drops the connection', (socket: net.Socket) => socket.destroy()],
        ['closes its side of the connection', (socket: net.Socket) => socket.end()]
    ] as const) {
        it(`reports ECONNECTION when the client ${how} before the handler answers`, async () => {
            let canReplyAtEnd: boolean | undefined;
            let [ended, setEnded] = deferred<void>();
            let [replied, setReplied] = deferred<Error | null>();
            await withClient(
                {
                    ...options,
                    onData(stream, session, callback) {
                        stream.resume();
                        stream.on('end', () => {
                            canReplyAtEnd = session.canReply!();
                            setEnded();
                            // the handler takes its time, the client leaves meanwhile
                            waitFor(() => !session.canReply!()).then(
                                () => callback(null, 'Queued', setReplied),
                                err => setReplied(err)
                            );
                        });
                    }
                },
                async client => {
                    await startData(client);
                    client.write(MESSAGE + '\r\n');
                    await ended;
                    leave(client.socket);
                    let err = (await replied) as (Error & { code?: string }) | null;
                    assert.ok(err, 'the handler learns the reply was not written');
                    assert.equal(err.code, 'ECONNECTION');
                }
            );
            assert.equal(canReplyAtEnd, true);
        });
    }

    it('reports once for all the replies of an LMTP transaction', async () => {
        let reports: (Error | null)[] = [];
        await withClient(
            {
                ...options,
                lmtp: true,
                onData(stream, session, callback) {
                    stream.resume();
                    stream.on('end', () => {
                        let refused: Error & { responseCode?: number } = new Error('Mailbox full');
                        refused.responseCode = 452;
                        callback(null, ['Delivered', refused], err => reports.push(err));
                    });
                }
            },
            async client => {
                await startData(client, ['a@example.com', 'b@example.com'], 'LHLO');
                client.write(MESSAGE + '\r\n');
                assert.equal((await client.read())!.code, 250);
                assert.equal((await client.read())!.code, 452);
                await waitFor(() => reports.length > 0);
                await wait(50);
            }
        );
        assert.deepEqual(reports, [null]);
    });

    it('keeps the session plain data', async () => {
        let session: SMTPServerSession | undefined;
        await withClient(
            {
                ...options,
                onConnect(s, callback) {
                    session = s;
                    callback();
                }
            },
            async client => {
                assert.equal((await client.command('NOOP'))!.code, 250);
            }
        );
        assert.ok(session);
        assert.equal(typeof session.canReply, 'function');
        assert.ok(!Object.keys(session).includes('canReply'));
        assert.ok(!('canReply' in JSON.parse(JSON.stringify(session))));
        assert.ok(!('canReply' in { ...session }));
    });
});
