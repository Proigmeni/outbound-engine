import type { AddressInfo } from 'node:net';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { afterEach, describe, expect, it } from 'vitest';
import { NodemailerTransport, SmtpSendError, type SmtpAccount } from '../../src/adapters/smtp/index.js';

/**
 * NodemailerTransport against a real SMTP server in-process, so the error
 * classification is tested on what nodemailer actually emits.
 */

const servers: SMTPServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

const received: string[] = [];

async function startServer(overrides: Partial<SMTPServerOptions> = {}): Promise<number> {
  const server = new SMTPServer({
    secure: false,
    disabledCommands: [],
    authMethods: ['PLAIN', 'LOGIN'],
    logger: false,
    onAuth(auth, _session, cb) {
      if (auth.username === 'sender@try.example.com' && auth.password === 'app-pass') return cb(null, { user: auth.username });
      return cb(new Error('Username and Password not accepted'));
    },
    onData(stream, _session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        cb();
      });
    },
    ...overrides,
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.server.address() as AddressInfo).port;
}

const transport = new NodemailerTransport({ tls: { rejectUnauthorized: false }, socketTimeout: 500, connectionTimeout: 1000, greetingTimeout: 1000 });
const account = (port: number, password = 'app-pass'): SmtpAccount => ({ host: '127.0.0.1', port, secure: false, username: 'sender@try.example.com', password });
const email = {
  from: { name: 'Alex Rivera', address: 'sender@try.example.com' },
  to: 'jane@prospect.example.net',
  subject: 'Re: Quick question',
  text: 'Hi Jane, following up.',
  messageId: '<step2-abc@try.example.com>',
  inReplyTo: '<step1-abc@try.example.com>',
  references: ['<step1-abc@try.example.com>'],
};

async function failure(p: Promise<unknown>): Promise<SmtpSendError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SmtpSendError);
    return e as SmtpSendError;
  }
  throw new Error('expected a failure');
}

describe('NodemailerTransport', () => {
  it('sends a plain-text, threaded message over STARTTLS with our Message-ID', async () => {
    received.length = 0;
    const port = await startServer();
    const res = await transport.send(account(port), email);
    expect(res.response).toMatch(/^250/);
    const raw = received[0]!;
    expect(raw).toMatch(/^Message-ID: <step2-abc@try\.example\.com>$/m);
    expect(raw).toMatch(/^In-Reply-To: <step1-abc@try\.example\.com>$/m);
    expect(raw).toMatch(/^References: <step1-abc@try\.example\.com>$/m);
    expect(raw).toMatch(/^Content-Type: text\/plain/m);
    expect(raw).not.toMatch(/text\/html|X-Mailer/i);
  });

  it('verifies a login and reports a bad password as AUTH', async () => {
    const port = await startServer();
    await expect(transport.verify(account(port))).resolves.toBeUndefined();
    expect((await failure(transport.verify(account(port, 'wrong')))).kind).toBe('AUTH');
  });

  it('classifies a 5xx on RCPT TO as a recipient rejection', async () => {
    const port = await startServer({
      onRcptTo(_a, _s, cb) {
        cb(Object.assign(new Error('5.1.1 The email account that you tried to reach does not exist'), { responseCode: 550 }));
      },
    });
    const e = await failure(transport.send(account(port), email));
    expect(e).toMatchObject({ kind: 'RECIPIENT_REJECTED', responseCode: 550, command: 'RCPT TO' });
  });

  it('classifies a 5xx on MAIL FROM (e.g. daily sending limit) as a sender refusal, not a bounce', async () => {
    const port = await startServer({
      onMailFrom(_a, _s, cb) {
        cb(Object.assign(new Error('5.4.5 Daily user sending limit exceeded'), { responseCode: 550 }));
      },
    });
    expect((await failure(transport.send(account(port), email))).kind).toBe('SENDER_REFUSED');
  });

  it('classifies a 4xx after DATA as transient (the server said it did not take it)', async () => {
    const port = await startServer({
      onData(stream, _s, cb) {
        stream.resume();
        stream.on('end', () => cb(Object.assign(new Error('4.7.0 Try again later'), { responseCode: 451 })));
      },
    });
    expect((await failure(transport.send(account(port), email))).kind).toBe('TRANSIENT');
  });

  it('classifies a timeout after the message was transmitted as UNCERTAIN, never transient', async () => {
    received.length = 0;
    const port = await startServer({
      onData(stream) {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        // The server has the whole message but never answers: it may or may not deliver it.
        stream.on('end', () => received.push(Buffer.concat(chunks).toString('utf8')));
      },
    });
    const e = await failure(transport.send(account(port), email));
    expect(e.kind).toBe('UNCERTAIN');
    expect(received).toHaveLength(1);
  });

  it('classifies a refused connection as transient', async () => {
    const port = await startServer();
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    expect((await failure(transport.send(account(port), email))).kind).toBe('TRANSIENT');
  });

  it('refuses to log in over a plain connection that does not offer STARTTLS', async () => {
    const port = await startServer({ disabledCommands: ['STARTTLS'] });
    const e = await failure(transport.verify(account(port)));
    expect(e.kind).not.toBe('AUTH');
  });
});
