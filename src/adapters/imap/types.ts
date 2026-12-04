export interface ImapAccount {
  host: string;
  port: number;
  username: string;
  /** Decrypted just before use; never logged. */
  password: string;
}

/**
 * Stored per folder in Mailbox.imapCursors. That column is JSON, which cannot hold
 * bigint: serialise both fields as decimal strings and parse them back on read.
 */
export interface FolderCursor {
  uidValidity: bigint;
  lastUid: bigint;
}

export interface FetchedMessage {
  folder: string;
  uidValidity: bigint;
  uid: bigint;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  from: string;
  subject?: string;
  text?: string;
  headers: Record<string, string>;
  receivedAt: Date;
  /** Raw RFC 822 source, needed to parse DSN (bounce) reports. */
  source: Buffer;
}

export interface FolderSync {
  folder: string;
  /** Persist only after every message in `messages` has been stored. */
  cursor: FolderCursor;
  /** true when UIDVALIDITY changed and the folder was re-read from the start. */
  reset: boolean;
  messages: FetchedMessage[];
}

export class ImapAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImapAuthError';
  }
}

/** Connection-level IMAP failure (DNS, TLS, timeout): retryable. */
export class ImapConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImapConnectionError';
  }
}

export interface MailboxReader {
  /**
   * Fetches messages newer than each folder's cursor. `folders` should include
   * the spam folder: replies to cold email often land there.
   */
  fetchNew(
    account: ImapAccount,
    folders: string[],
    cursors: Record<string, FolderCursor | undefined>,
  ): Promise<FolderSync[]>;
  /** Used by the send reconciler: was this Message-ID actually sent? */
  findInSent(account: ImapAccount, messageId: string): Promise<boolean>;
  /** Used by onboarding to validate BYO credentials. */
  verify(account: ImapAccount): Promise<void>;
}
