import { SmtpSendError, type MailTransport, type OutboundEmail, type SmtpAccount } from './types.js';

/** Records sends; failures can be scripted per address or per account. */
export class MockMailTransport implements MailTransport {
  readonly sent: Array<{ account: SmtpAccount; email: OutboundEmail }> = [];
  /** Recipient address → error thrown by `send`. */
  readonly sendFailures = new Map<string, SmtpSendError>();
  /** SMTP username → error thrown by `verify` and `send`. */
  readonly accountFailures = new Map<string, SmtpSendError>();

  async send(account: SmtpAccount, email: OutboundEmail): Promise<{ response: string }> {
    const accountErr = this.accountFailures.get(account.username);
    if (accountErr) throw accountErr;
    const err = this.sendFailures.get(email.to);
    if (err) throw err;
    this.sent.push({ account, email });
    return { response: `250 2.0.0 OK ${email.messageId}` };
  }

  async verify(account: SmtpAccount): Promise<void> {
    const err = this.accountFailures.get(account.username);
    if (err) throw err;
  }

  failAuth(username: string): void {
    this.accountFailures.set(username, new SmtpSendError('AUTH', '535 5.7.8 Username and Password not accepted', 535));
  }
}
