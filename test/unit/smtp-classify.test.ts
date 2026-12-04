import { describe, expect, it } from 'vitest';
import { classifySmtpError, type SmtpPhase } from '../../src/adapters/smtp/nodemailer.js';
import { classifyImapError, ImapAuthError, ImapConnectionError } from '../../src/adapters/imap/index.js';

const err = (fields: Record<string, unknown>) => Object.assign(new Error('x'), fields);

/** Shapes nodemailer's SMTPConnection actually emits (network errors always say command "CONN"). */
describe('classifySmtpError', () => {
  it.each<[Record<string, unknown>, SmtpPhase, string]>([
    [{ code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN' }, 'auth', 'AUTH'],
    [{ code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' }, 'send', 'RECIPIENT_REJECTED'],
    [{ code: 'EENVELOPE', responseCode: 550, command: 'MAIL FROM' }, 'send', 'SENDER_REFUSED'],
    [{ code: 'EMESSAGE', responseCode: 554, command: 'DATA' }, 'send', 'SENDER_REFUSED'],
    [{ code: 'EENVELOPE', responseCode: 452, command: 'RCPT TO' }, 'send', 'TRANSIENT'],
    [{ code: 'EMESSAGE', responseCode: 451, command: 'DATA' }, 'send', 'TRANSIENT'],
    [{ code: 'ETIMEDOUT', command: 'CONN' }, 'connect', 'TRANSIENT'],
    [{ code: 'ESOCKET', command: 'CONN' }, 'auth', 'TRANSIENT'],
    [{ code: 'ETIMEDOUT', command: 'CONN' }, 'send', 'UNCERTAIN'],
    [{ code: 'ECONNECTION', command: 'CONN' }, 'send', 'UNCERTAIN'],
    [{ code: 'ESOMETHINGNEW' }, 'connect', 'UNCERTAIN'],
  ])('%o in %s → %s', (fields, phase, kind) => {
    expect(classifySmtpError(err(fields), phase).kind).toBe(kind);
  });

  it('keeps the response code, response and command', () => {
    const e = classifySmtpError(err({ responseCode: 550, response: '550 5.1.1 no such user', command: 'RCPT TO' }), 'send');
    expect(e).toMatchObject({ responseCode: 550, response: '550 5.1.1 no such user', command: 'RCPT TO' });
  });
});

describe('classifyImapError', () => {
  it('separates auth failures from connection failures', () => {
    expect(classifyImapError(err({ authenticationFailed: true }))).toBeInstanceOf(ImapAuthError);
    expect(classifyImapError(err({ code: 'ECONNREFUSED' }))).toBeInstanceOf(ImapConnectionError);
  });
});
