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

/** One message as stored on the server. Parsing happens in src/modules/inbound. */
export interface FetchedMessage {
  folder: string;
  uidValidity: bigint;
  uid: bigint;
  /** The server's INTERNALDATE (arrival time). */
  receivedAt: Date;
  /** Raw RFC 822 source. */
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
   * Fetches messages newer than each folder's cursor. `folders` holds mailbox paths
   * or special-use flags ("\\Junk"); results and cursors are keyed by the real path.
   * Include the spam folder: replies to cold email often land there.
   * A folder without a cursor starts at its current end (nothing returned).
   * A UIDVALIDITY change re-reads the most recent `maxMessages` (duplicates are
   * the caller's to drop). At most `maxMessages` per folder per call; the cursor
   * advances only past what was returned.
   */
  fetchNew(
    account: ImapAccount,
    folders: string[],
    cursors: Record<string, FolderCursor | undefined>,
    opts?: { maxMessages?: number },
  ): Promise<FolderSync[]>;
  /** Used by the send reconciler: was this Message-ID actually sent? */
  findInSent(account: ImapAccount, messageId: string): Promise<boolean>;
  /** Used by onboarding to validate BYO credentials. */
  verify(account: ImapAccount): Promise<void>;
}
