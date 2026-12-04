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
 * IMAP over imapflow. `verify` is used by mailbox onboarding (M3). Polling and
 * the Sent-folder lookup are built with the inbound pipeline (M7), where a
 * sandbox mailbox is available to test them against.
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

  async findInSent(_account: ImapAccount, _messageId: string): Promise<boolean> {
    throw new NotImplementedError('Sent-folder lookup (M6/M7)');
  }
}

export function classifyImapError(err: unknown): Error {
  const e = (err ?? {}) as { authenticationFailed?: boolean; message?: string; responseText?: string };
  if (e.authenticationFailed) return new ImapAuthError(e.responseText ?? e.message ?? 'IMAP authentication failed');
  return new ImapConnectionError(e.message ?? String(err));
}
