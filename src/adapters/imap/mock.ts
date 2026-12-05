import { ImapAuthError, type FolderCursor, type FolderSync, type ImapAccount, type MailboxReader } from './types.js';

/** In-memory IMAP: queue messages per username; script auth failures. */
export class MockMailboxReader implements MailboxReader {
  readonly authFailures = new Set<string>();
  readonly sentMessageIds = new Set<string>();
  readonly pending = new Map<string, FolderSync[]>();

  async verify(account: ImapAccount): Promise<void> {
    if (this.authFailures.has(account.username)) throw new ImapAuthError('[AUTHENTICATIONFAILED] Invalid credentials');
  }

  readonly fetchCalls: Array<{ username: string; folders: string[]; cursors: Record<string, FolderCursor | undefined> }> = [];

  async fetchNew(account: ImapAccount, folders: string[], cursors: Record<string, FolderCursor | undefined>): Promise<FolderSync[]> {
    this.fetchCalls.push({ username: account.username, folders, cursors: { ...cursors } });
    await this.verify(account);
    const out = this.pending.get(account.username) ?? [];
    this.pending.delete(account.username);
    return out;
  }

  async findInSent(account: ImapAccount, messageId: string): Promise<boolean> {
    await this.verify(account);
    return this.sentMessageIds.has(messageId);
  }
}
