import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { ImapFlow } from 'imapflow';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapAuthError, ImapFlowReader, type FolderCursor, type ImapAccount } from '../../src/adapters/imap/index.js';

/**
 * ImapFlowReader against hoodiecrow, a strict in-memory IMAP server, laid out
 * like Gmail ([Gmail]/Spam and [Gmail]/Sent Mail with special-use flags).
 */
const require = createRequire(import.meta.url);
const hoodiecrow = require('hoodiecrow-imap') as (opts: unknown) => {
  listen(port: number, host: string, cb: () => void): void;
  close(cb: () => void): void;
  server: { address(): AddressInfo };
};

const raw = (id: string, subject: string, extra = '') =>
  `From: Jane <jane@prospect.example>\r\nTo: alex@try.example\r\nSubject: ${subject}\r\nMessage-ID: <${id}@prospect.example>\r\n${extra}Content-Type: text/plain\r\n\r\nBody of ${id}\r\n`;

function gmailStorage(opts: { inboxUidValidity?: number } = {}) {
  return {
    INBOX: {
      uidvalidity: opts.inboxUidValidity ?? 100,
      messages: [
        { raw: raw('a', 'first'), internaldate: '2026-03-01T10:00:00Z' },
        { raw: raw('b', 'second'), internaldate: '2026-03-01T11:00:00Z' },
      ],
    },
    '': {
      separator: '/',
      folders: {
        '[Gmail]': {
          flags: ['\\Noselect'],
          folders: {
            Spam: { 'special-use': '\\Junk', messages: [{ raw: raw('spam-1', 'Re: Quick question'), internaldate: '2026-03-01T12:00:00Z' }] },
            'Sent Mail': {
              'special-use': '\\Sent',
              messages: [{ raw: 'From: alex@try.example\r\nTo: jane@prospect.example\r\nSubject: Quick question\r\nMessage-ID: <sent-1@try.example>\r\n\r\nHi\r\n' }],
            },
          },
        },
      },
    },
  };
}

const servers: Array<ReturnType<typeof hoodiecrow>> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function start(storage = gmailStorage()): Promise<ImapAccount> {
  const server = hoodiecrow({ plugins: ['SPECIAL-USE', 'UIDPLUS'], storage });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { host: '127.0.0.1', port: server.server.address().port, username: 'testuser', password: 'testpass' };
}

/** Delivers a new message the way a mail server would: APPEND over IMAP. */
async function deliver(account: ImapAccount, folder: string, message: string): Promise<void> {
  const c = new ImapFlow({ host: account.host, port: account.port, secure: false, doSTARTTLS: false, auth: { user: account.username, pass: account.password }, logger: false });
  await c.connect();
  await c.append(folder, message);
  await c.logout();
}

const reader = new ImapFlowReader({ insecure: true });
const FOLDERS = ['INBOX', '\\Junk'];

describe('ImapFlowReader.fetchNew', () => {
  it('starts each folder at its current end, then returns only new mail, including spam', async () => {
    const account = await start();
    const first = await reader.fetchNew(account, FOLDERS, {});
    expect(first.map((s) => [s.folder, s.messages.length, s.cursor.uidValidity, s.cursor.lastUid])).toEqual([
      ['INBOX', 0, 100n, 2n],
      ['[Gmail]/Spam', 0, first[1]!.cursor.uidValidity, 1n],
    ]);

    const cursors: Record<string, FolderCursor> = Object.fromEntries(first.map((s) => [s.folder, s.cursor]));
    expect((await reader.fetchNew(account, FOLDERS, cursors)).every((s) => s.messages.length === 0)).toBe(true);

    await deliver(account, 'INBOX', raw('c', 'Re: Quick question'));
    await deliver(account, '[Gmail]/Spam', raw('spam-2', 'Re: Quick question'));
    const next = await reader.fetchNew(account, FOLDERS, cursors);
    const inbox = next.find((s) => s.folder === 'INBOX')!;
    expect(inbox.messages.map((m) => [m.uid, m.source.toString().includes('<c@prospect.example>')])).toEqual([[3n, true]]);
    expect(inbox.cursor.lastUid).toBe(3n);
    expect(next.find((s) => s.folder === '[Gmail]/Spam')!.messages).toHaveLength(1);
  });

  it('pages: returns at most maxMessages and advances the cursor only past them', async () => {
    const account = await start();
    const [start0] = await reader.fetchNew(account, ['INBOX'], {});
    for (const id of ['n1', 'n2', 'n3']) await deliver(account, 'INBOX', raw(id, 'x'));
    const page1 = await reader.fetchNew(account, ['INBOX'], { INBOX: start0!.cursor }, { maxMessages: 2 });
    expect(page1[0]!.messages.map((m) => m.uid)).toEqual([3n, 4n]);
    const page2 = await reader.fetchNew(account, ['INBOX'], { INBOX: page1[0]!.cursor }, { maxMessages: 2 });
    expect(page2[0]!.messages.map((m) => m.uid)).toEqual([5n]);
  });

  it('re-reads recent mail when UIDVALIDITY changes', async () => {
    const account = await start(gmailStorage({ inboxUidValidity: 200 }));
    const out = await reader.fetchNew(account, ['INBOX'], { INBOX: { uidValidity: 100n, lastUid: 50n } });
    expect(out[0]).toMatchObject({ reset: true, cursor: { uidValidity: 200n, lastUid: 2n } });
    expect(out[0]!.messages).toHaveLength(2);
  });

  it('skips a special-use folder the server does not have', async () => {
    const account = await start({ INBOX: { messages: [] } } as never);
    const out = await reader.fetchNew(account, ['INBOX', '\\Junk'], {});
    expect(out.map((s) => s.folder)).toEqual(['INBOX']);
  });
});

describe('ImapFlowReader.findInSent', () => {
  it('finds a message in the \\Sent folder by Message-ID, and only that', async () => {
    const account = await start();
    expect(await reader.findInSent(account, '<sent-1@try.example>')).toBe(true);
    expect(await reader.findInSent(account, '<never-sent@try.example>')).toBe(false);
  });
});

describe('ImapFlowReader.verify', () => {
  it('accepts good credentials and reports bad ones as an auth error', async () => {
    const account = await start();
    await expect(reader.verify(account)).resolves.toBeUndefined();
    await expect(reader.verify({ ...account, password: 'wrong' })).rejects.toBeInstanceOf(ImapAuthError);
  });
});
