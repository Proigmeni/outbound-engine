import { ImapFlow } from 'imapflow';
import {
  ImapAuthError,
  ImapConnectionError,
  type FetchedMessage,
  type FolderCursor,
  type FolderSync,
  type ImapAccount,
  type MailboxReader,
} from './types.js';

export interface ImapFlowReaderOptions {
  /** Test hook: plain connection (no TLS), e.g. for a local IMAP test server. */
  insecure?: boolean;
}

function client(account: ImapAccount, opts: ImapFlowReaderOptions): ImapFlow {
  return new ImapFlow({
    host: account.host,
    port: account.port,
    secure: !opts.insecure,
    ...(opts.insecure ? { doSTARTTLS: false } : {}),
    auth: { user: account.username, pass: account.password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
  });
}

/**
 * IMAP over imapflow: `verify` for mailbox onboarding, `findInSent` for the send
 * reconciler, `fetchNew` for inbound polling. Tested against hoodiecrow, a strict
 * in-memory IMAP server (test/unit/imap-reader.test.ts).
 */
export class ImapFlowReader implements MailboxReader {
  constructor(private readonly opts: ImapFlowReaderOptions = {}) {}

  async verify(account: ImapAccount): Promise<void> {
    const c = client(account, this.opts);
    try {
      await c.connect();
    } catch (err) {
      throw classifyImapError(err);
    }
    await c.logout().catch(() => undefined);
  }

  async fetchNew(
    account: ImapAccount,
    folders: string[],
    cursors: Record<string, FolderCursor | undefined>,
    opts: { maxMessages?: number } = {},
  ): Promise<FolderSync[]> {
    const max = opts.maxMessages ?? 200;
    const c = client(account, this.opts);
    try {
      await c.connect();
    } catch (err) {
      throw classifyImapError(err);
    }
    try {
      const listed = await c.list();
      const paths = [
        ...new Set(
          folders
            .map((f) => (f.startsWith('\\') ? listed.find((l) => l.specialUse === f)?.path : listed.find((l) => l.path === f)?.path))
            .filter((p): p is string => Boolean(p)),
        ),
      ];

      const out: FolderSync[] = [];
      for (const path of paths) {
        const lock = await c.getMailboxLock(path, { readOnly: true });
        try {
          const mailbox = c.mailbox;
          if (!mailbox) throw new Error(`Could not open ${path}`);
          const uidValidity = BigInt(mailbox.uidValidity);
          const lastExisting = BigInt(Math.max(0, (mailbox.uidNext ?? 1) - 1));
          const cursor = cursors[path];

          if (!cursor) {
            out.push({ folder: path, cursor: { uidValidity, lastUid: lastExisting }, reset: false, messages: [] });
            continue;
          }

          let uids: number[];
          const reset = cursor.uidValidity !== uidValidity;
          if (reset) {
            // Re-read the most recent messages (by UID, not by date: SEARCH SINCE support varies).
            const found = await c.search({ all: true }, { uid: true });
            if (!Array.isArray(found)) throw new Error(`IMAP search failed in ${path}`);
            uids = found.sort((a, b) => a - b).slice(-max);
          } else if (lastExisting <= cursor.lastUid) {
            uids = [];
          } else {
            const found = await c.search({ uid: `${cursor.lastUid + 1n}:*` }, { uid: true });
            if (!Array.isArray(found)) throw new Error(`IMAP search failed in ${path}`);
            // "n:*" also matches the highest UID when nothing is newer: filter again.
            uids = found.filter((u) => BigInt(u) > cursor.lastUid);
          }
          uids = uids.sort((a, b) => a - b).slice(0, max);

          const messages: FetchedMessage[] = [];
          if (uids.length > 0) {
            for await (const m of c.fetch(uids.join(','), { uid: true, source: true, internalDate: true }, { uid: true })) {
              if (!m.source) continue;
              messages.push({
                folder: path,
                uidValidity,
                uid: BigInt(m.uid),
                receivedAt: m.internalDate ? new Date(m.internalDate) : new Date(),
                source: m.source,
              });
            }
          }
          const highest = uids.length > 0 ? BigInt(uids[uids.length - 1]!) : reset ? lastExisting : cursor.lastUid;
          out.push({ folder: path, cursor: { uidValidity, lastUid: highest }, reset, messages });
        } finally {
          lock.release();
        }
      }
      return out;
    } finally {
      await c.logout().catch(() => undefined);
    }
  }

  /**
   * Used by the send reconciler. Finds the Sent folder by its \\Sent special-use flag
   * (Gmail: "[Gmail]/Sent Mail") and searches it for the Message-ID header. Not yet
   * exercised against a real server: covered by the sandbox e2e in M8.
   */
  async findInSent(account: ImapAccount, messageId: string): Promise<boolean> {
    const c = client(account, this.opts);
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
