import { ImapAuthError, type FolderCursor } from '../../adapters/imap/types.js';
import type { OperatorAlert } from '../../adapters/notifier/types.js';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { logger } from '../../lib/logger.js';
import type { Actor } from '../audit/index.js';
import { openCredentials, pauseMailbox } from '../infra/mailboxes.js';
import { parseInbound } from './parse.js';
import { matchAndHaltOnStore } from './process.js';

/** INBOX plus the spam folder: replies to cold email often land in spam. */
export const POLLED_FOLDERS = ['INBOX', '\\Junk'];
const AUTH_FAILURES_BEFORE_PAUSE = 3;
const POLLER: Actor = { type: 'SYSTEM', id: 'imap-poller' };

type StoredCursors = Record<string, { uidValidity: string; lastUid: string }>;

/** Mailbox.imapCursors is JSON, which cannot hold bigint: values are decimal strings. */
export function readCursors(json: unknown): Record<string, FolderCursor> {
  const out: Record<string, FolderCursor> = {};
  for (const [folder, c] of Object.entries((json ?? {}) as StoredCursors)) {
    out[folder] = { uidValidity: BigInt(c.uidValidity), lastUid: BigInt(c.lastUid) };
  }
  return out;
}

function writeCursors(cursors: Record<string, FolderCursor>): StoredCursors {
  return Object.fromEntries(Object.entries(cursors).map(([f, c]) => [f, { uidValidity: c.uidValidity.toString(), lastUid: c.lastUid.toString() }]));
}

export interface PollResult {
  stored: string[];
  authFailed?: boolean;
}

/**
 * Reads new mail from one mailbox (ACTIVE or PAUSED: replies keep arriving while a
 * mailbox is paused), stores each message as an InboundMessage, and advances the
 * folder cursors in the same transaction. Duplicates (re-reads after a UIDVALIDITY
 * change, overlapping polls) are dropped by the (mailbox, folder, uidValidity, uid)
 * unique key. Returns the new ids for the caller to queue for processing.
 */
export async function pollMailbox(t: Tenant, deps: Pick<Deps, 'reader' | 'box' | 'now' | 'notifier'>, mailboxId: string): Promise<PollResult> {
  const mailbox = await t.db.mailbox.findUnique({ where: { id: mailboxId } });
  if (!mailbox || !['ACTIVE', 'PAUSED'].includes(mailbox.status)) return { stored: [] };
  const now = deps.now();
  const cursors = readCursors(mailbox.imapCursors);
  const creds = openCredentials(deps, mailbox);

  let syncs;
  try {
    syncs = await deps.reader.fetchNew(
      { host: mailbox.imapHost, port: mailbox.imapPort, username: mailbox.username, password: creds.imapPassword },
      POLLED_FOLDERS,
      cursors,
    );
  } catch (err) {
    if (!(err instanceof ImapAuthError)) throw err;
    return { stored: [], authFailed: true, ...(await recordAuthFailure(t, deps, mailbox, err.message, now)) };
  }

  const rows: Prisma.InboundMessageCreateManyInput[] = [];
  for (const sync of syncs) {
    cursors[sync.folder] = sync.cursor;
    for (const m of sync.messages) {
      let parsed;
      try {
        parsed = await parseInbound(m.source);
      } catch (err) {
        logger.warn({ err, mailboxId, uid: m.uid.toString() }, 'could not parse an inbound message');
        continue;
      }
      if (parsed.fromEmail === mailbox.email.toLowerCase()) continue;
      rows.push({
        clientId: t.clientId,
        mailboxId,
        imapFolder: m.folder,
        imapUidValidity: m.uidValidity,
        imapUid: m.uid,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
        fromEmail: parsed.fromEmail,
        subject: parsed.subject,
        bodyText: parsed.text,
        rawHeaders: { ...parsed.headers, ...(parsed.bounce ? { bounce: parsed.bounce } : {}) } as Prisma.InputJsonValue,
        receivedAt: m.receivedAt,
        type: parsed.bounce ? 'BOUNCE' : parsed.autoReply ? 'AUTO_REPLY' : 'REPLY',
        bounceIsHard: parsed.bounce?.hard ?? null,
        bounceDiagnostic: parsed.bounce?.diagnostic?.slice(0, 1000) ?? null,
      });
    }
  }

  const stored = await inTenantTx(t, async ({ db }) => {
    const created =
      rows.length > 0
        ? await db.inboundMessage.createManyAndReturn({
            data: rows,
            skipDuplicates: true,
            select: { id: true, type: true, inReplyTo: true, references: true, fromEmail: true, mailboxId: true, rawHeaders: true },
          })
        : [];
    for (const row of created) await matchAndHaltOnStore(db, row, now);
    await db.mailbox.update({
      where: { id: mailboxId },
      data: { imapCursors: writeCursors(cursors), lastPolledAt: now, authFailures: 0 },
    });
    return created.map((c) => c.id);
  });
  return { stored };
}

async function recordAuthFailure(
  t: Tenant,
  deps: Pick<Deps, 'notifier'>,
  mailbox: { id: string; email: string; authFailures: number },
  detail: string,
  now: Date,
): Promise<Record<string, never>> {
  let alert: OperatorAlert | undefined;
  await inTenantTx(t, async (tx) => {
    const updated = await tx.db.mailbox.update({ where: { id: mailbox.id }, data: { authFailures: { increment: 1 } } });
    if (updated.authFailures >= AUTH_FAILURES_BEFORE_PAUSE) {
      const paused = await pauseMailbox(tx, mailbox.id, 'AUTH_FAILURE', POLLER, `IMAP login rejected ${updated.authFailures} times: ${detail}`, now);
      if (paused) alert = { severity: 'critical', action: 'mailbox.paused', clientId: t.clientId, title: `Mailbox ${mailbox.email} paused: IMAP login rejected`, detail };
    }
  });
  if (alert) await deps.notifier.notify(alert).catch(() => undefined);
  return {};
}
