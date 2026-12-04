import { ImapFlow } from 'imapflow';
import { NotImplementedError } from '../../lib/errors.js';
import {
  ImapAuthError,
  ImapConnectionError,
  type FolderCursor,
  type FolderSync,
  type ImapAccount,
  type MailboxReader,
} from './types.js';

function client(account: ImapAccount): ImapFlow {
  return new ImapFlow({
    host: account.host,
    port: account.port,
    secure: true,
    auth: { user: account.username, pass: account.password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
  });
}

/**
 * IMAP over imapflow. `verify` is used by mailbox onboarding (M3), `findInSent`
 * by the send reconciler (M6). Polling is built with the inbound pipeline (M7).
 */
export class ImapFlowReader implements MailboxReader {
  async verify(account: ImapAccount): Promise<void> {
    const c = client(account);
    try {
      await c.connect();
    } catch (err) {
      throw classifyImapError(err);
    }
    await c.logout().catch(() => undefined);
  }

  async fetchNew(
    _account: ImapAccount,
    _folders: string[],
    _cursors: Record<string, FolderCursor | undefined>,
  ): Promise<FolderSync[]> {
    throw new NotImplementedError('IMAP polling (M7)');
  }

  /**
   * Used by the send reconciler. Finds the Sent folder by its \\Sent special-use flag
   * (Gmail: "[Gmail]/Sent Mail") and searches it for the Message-ID header. Not yet
   * exercised against a real server: covered by the sandbox e2e in M8.
   */
  async findInSent(account: ImapAccount, messageId: string): Promise<boolean> {
    const c = client(account);
    try {
      await c.connect();
    } catch (err) {
      throw classifyImapError(err);
    }
    try {
      const folders = await c.list();
      const sent = folders.find((f) => f.specialUse === '\\Sent') ?? folders.find((f) => /^(sent|sent items|sent mail|\[gmail\]\/sent mail)$/i.test(f.path));
      if (!sent) throw new Error('No Sent folder found');
      const lock = await c.getMailboxLock(sent.path, { readOnly: true });
      try {
        const hits = await c.search({ header: { 'message-id': messageId } }, { uid: true });
        // imapflow returns false when the search itself failed: that is not "not found".
        if (!Array.isArray(hits)) throw new Error('IMAP search failed');
        return hits.length > 0;
      } finally {
        lock.release();
      }
    } finally {
      await c.logout().catch(() => undefined);
    }
  }
}

export function classifyImapError(err: unknown): Error {
  const e = (err ?? {}) as { authenticationFailed?: boolean; message?: string; responseText?: string };
  if (e.authenticationFailed) return new ImapAuthError(e.responseText ?? e.message ?? 'IMAP authentication failed');
  return new ImapConnectionError(e.message ?? String(err));
}
