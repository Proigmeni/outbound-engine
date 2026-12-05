import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import SMTPConnection from 'nodemailer/lib/smtp-connection/index.js';
import type { ConnectionOptions } from 'node:tls';
import { SmtpSendError, type MailTransport, type OutboundEmail, type SmtpAccount, type SmtpFailureKind } from './types.js';

/**
 * Where a failure happened. Nodemailer tags every network error with command
 * "CONN" whatever the stage, so the stage is tracked here instead: only a network
 * failure in the `send` phase can mean the server accepted the message.
 */
export type SmtpPhase = 'connect' | 'auth' | 'send';

export interface NodemailerTransportOptions {
  connectionTimeout?: number;
  greetingTimeout?: number;
  socketTimeout?: number;
  /** Test hook, e.g. `{ rejectUnauthorized: false }` for a local server. */
  tls?: ConnectionOptions;
}

/**
 * SMTP over nodemailer's low-level connection, driven in explicit phases
 * (connect → login → send) so failures can be classified safely. One connection
 * per send: volumes are tens per mailbox per day.
 */
export class NodemailerTransport implements MailTransport {
  constructor(private readonly opts: NodemailerTransportOptions = {}) {}

  async send(account: SmtpAccount, email: OutboundEmail): Promise<{ response: string }> {
    const raw = await new MailComposer({
      from: { name: email.from.name, address: email.from.address },
      to: email.to,
      subject: email.subject,
      text: email.text,
      messageId: email.messageId,
      date: new Date(),
      ...(email.inReplyTo ? { inReplyTo: email.inReplyTo } : {}),
      ...(email.references?.length ? { references: email.references } : {}),
      ...(email.replyTo ? { replyTo: email.replyTo } : {}),
    })
      .compile()
      .build();

    return this.session(account, async (conn) => {
      const info = await new Promise<SMTPConnection.SentMessageInfo>((resolve, reject) =>
        conn.send({ from: email.from.address, to: [email.to] }, raw, (err, i) => (err ? reject(err) : resolve(i))),
      );
      return { response: String(info.response ?? '') };
    });
  }

  async verify(account: SmtpAccount): Promise<void> {
    await this.session(account, async () => undefined);
  }

  private async session<T>(account: SmtpAccount, work: (conn: SMTPConnection) => Promise<T>): Promise<T> {
    const conn = new SMTPConnection({
      host: account.host,
      port: account.port,
      secure: account.secure,
      // On a plain port (587) refuse to continue without STARTTLS: never send a password in clear.
      requireTLS: !account.secure,
      connectionTimeout: this.opts.connectionTimeout ?? 15_000,
      greetingTimeout: this.opts.greetingTimeout ?? 10_000,
      socketTimeout: this.opts.socketTimeout ?? 60_000,
      ...(this.opts.tls ? { tls: this.opts.tls } : {}),
    });

    // Errors arrive both as 'error' events and as callback errors; whichever comes
    // first rejects the current phase. Without a listener, 'error' would crash the process.
    let fail: (err: unknown) => void = () => undefined;
    conn.on('error', (err) => fail(err));
    const step = <R>(fn: (resolve: (v: R) => void, reject: (e: unknown) => void) => void) =>
      new Promise<R>((resolve, reject) => {
        fail = reject;
        fn(resolve, reject);
      });

    let phase: SmtpPhase = 'connect';
    try {
      await step<void>((resolve) => conn.connect(() => resolve()));
      phase = 'auth';
      await step<void>((resolve, reject) =>
        conn.login({ user: account.username, pass: account.password }, (err) => (err ? reject(err) : resolve())),
      );
      phase = 'send';
      const result = await step<T>((resolve, reject) => {
        work(conn).then(resolve, reject);
      });
      conn.quit();
      return result;
    } catch (err) {
      conn.close();
      throw classifySmtpError(err, phase);
    }
  }
}

const NETWORK_CODES = new Set(['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNRESET', 'EDNS', 'ETLS', 'EPROTOCOL']);

/**
 * Maps an SMTP failure to the retry policy in ARCHITECTURE.md § Sending.
 * The rule that matters: once the send phase has started, a failure without an
 * SMTP response is UNCERTAIN (the server may have accepted the message) and is
 * never retried. Anything unrecognised is also UNCERTAIN.
 */
export function classifySmtpError(err: unknown, phase: SmtpPhase): SmtpSendError {
  if (err instanceof SmtpSendError) return err;
  const e = (err ?? {}) as SMTPConnection.SMTPError;
  const code = e.responseCode;
  const command = e.command?.toUpperCase();

  let kind: SmtpFailureKind;
  if (e.code === 'EAUTH' || code === 530 || code === 534 || code === 535) kind = 'AUTH';
  else if (code !== undefined && code >= 500 && code < 600) kind = command === 'RCPT TO' ? 'RECIPIENT_REJECTED' : 'SENDER_REFUSED';
  else if (code !== undefined && code >= 400 && code < 500) kind = 'TRANSIENT';
  else if (phase === 'send') kind = 'UNCERTAIN';
  else if (e.code && NETWORK_CODES.has(e.code)) kind = 'TRANSIENT';
  else kind = 'UNCERTAIN';

  return new SmtpSendError(kind, e.message ?? String(err), code, e.response, command);
}
