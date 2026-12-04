import type { PrismaClient } from '../../generated/prisma/client.js';
import { scopeToClient } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import { logger } from '../../lib/logger.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { openCredentials } from '../infra/mailboxes.js';
import { releaseReservation } from './release.js';
import { resolveUncertain } from './resolve.js';

const SYSTEM: Actor = { type: 'SYSTEM', id: 'send-reconciler' };
const STRANDED_AFTER_MS = 15 * 60_000;
const SENDING_STUCK_AFTER_MS = 10 * 60_000;
const UNCERTAIN_GRACE_MS = 30 * 60_000;
const LOST_RETRY_AFTER_MS = 30 * 60_000;
/** A control message must have had time to reach the Sent folder. */
const CONTROL_MIN_AGE_MS = 2 * 60_000;

export interface ReconcileResult {
  released: number;
  lostRetries: number;
  markedUncertain: number;
  confirmedSent: number;
  confirmedNotSent: number;
  /** Left UNCERTAIN: the Sent folder could not be read, or a "not found" could not be trusted. */
  unresolved: number;
}

type ReconcileDeps = Pick<Deps, 'reader' | 'box' | 'now' | 'notifier'>;

/**
 * Maintenance for the send path (every 5 minutes):
 *   - reservations no job claimed within 15 minutes are released;
 *   - a FAILED current step whose BullMQ retry never ran (job lost) is released after 30 minutes;
 *   - SENDING rows older than 10 minutes (the worker died mid-send) become UNCERTAIN;
 *   - UNCERTAIN rows are settled through the mailbox's Sent folder. Found → SENT.
 *     Not found after 30 minutes is trusted only if the same lookup first finds an
 *     earlier, known-SENT message from that mailbox (a positive control); otherwise
 *     the row stays UNCERTAIN and the operator is alerted once, to resolve it by hand.
 *     Nothing is resent on a guess.
 */
export async function reconcileSends(db: PrismaClient, deps: ReconcileDeps): Promise<ReconcileResult> {
  const now = deps.now();
  const result: ReconcileResult = { released: 0, lostRetries: 0, markedUncertain: 0, confirmedSent: 0, confirmedNotSent: 0, unresolved: 0 };

  const stranded = await db.campaignEnrollment.findMany({
    where: { reservedAt: { lt: new Date(now.getTime() - STRANDED_AFTER_MS) } },
    select: { id: true, clientId: true, nextStep: true, mailboxId: true, client: { select: { timezone: true } } },
  });
  for (const e of stranded) {
    await scopeToClient(db, e.clientId).$transaction(async (tx) => {
      await releaseReservation(tx, e, e.mailboxId, e.client.timezone, now);
      await recordAudit(tx, { actor: SYSTEM, action: 'enrollment.reservation_released', entityType: 'CampaignEnrollment', entityId: e.id, reason: 'send job never claimed it' });
    });
    result.released++;
  }

  const lost = await db.sentEmail.findMany({
    where: {
      status: 'FAILED',
      claimedAt: { lt: new Date(now.getTime() - LOST_RETRY_AFTER_MS) },
      enrollment: { status: 'ACTIVE', reservedAt: null, nextSendAt: null },
    },
    include: { enrollment: { select: { id: true, nextStep: true, client: { select: { timezone: true } } } } },
  });
  for (const s of lost.filter((s) => s.enrollment.nextStep === s.stepNumber)) {
    await scopeToClient(db, s.clientId).$transaction(async (tx) => {
      await releaseReservation(tx, s.enrollment, s.mailboxId, s.enrollment.client.timezone, now);
      await recordAudit(tx, { actor: SYSTEM, action: 'enrollment.reservation_released', entityType: 'CampaignEnrollment', entityId: s.enrollment.id, reason: 'failed send was never retried' });
    });
    result.lostRetries++;
  }

  const stuck = await db.sentEmail.updateMany({
    where: { status: 'SENDING', claimedAt: { lt: new Date(now.getTime() - SENDING_STUCK_AFTER_MS) } },
    data: { status: 'UNCERTAIN', errorMessage: 'worker stopped mid-send' },
  });
  result.markedUncertain = stuck.count;

  const uncertain = await db.sentEmail.findMany({ where: { status: 'UNCERTAIN' }, include: { mailbox: true }, take: 200 });
  for (const s of uncertain) {
    const account = () => {
      const creds = openCredentials(deps, s.mailbox);
      return { host: s.mailbox.imapHost, port: s.mailbox.imapPort, username: s.mailbox.username, password: creds.imapPassword };
    };
    const t = { db: scopeToClient(db, s.clientId), clientId: s.clientId };

    let found: boolean;
    try {
      found = await deps.reader.findInSent(account(), s.messageId);
    } catch (err) {
      logger.warn({ err, sentEmailId: s.id }, 'could not check the Sent folder');
      result.unresolved++;
      continue;
    }
    if (found) {
      await resolveUncertain(t, s.id, true, SYSTEM, now, 'found in the Sent folder');
      result.confirmedSent++;
      continue;
    }
    if (now.getTime() - s.claimedAt.getTime() < UNCERTAIN_GRACE_MS) {
      result.unresolved++;
      continue;
    }

    // Before trusting "not found", prove the lookup can find a message we know was sent.
    const control = await db.sentEmail.findFirst({
      where: { mailboxId: s.mailboxId, status: 'SENT', id: { not: s.id }, sentAt: { lt: new Date(now.getTime() - CONTROL_MIN_AGE_MS) } },
      orderBy: { sentAt: 'desc' },
      select: { messageId: true },
    });
    let trusted = false;
    if (control) {
      try {
        trusted = await deps.reader.findInSent(account(), control.messageId);
      } catch {
        trusted = false;
      }
    }
    if (trusted) {
      await resolveUncertain(t, s.id, false, SYSTEM, now, 'not in the Sent folder after 30 minutes');
      result.confirmedNotSent++;
      continue;
    }

    result.unresolved++;
    if (s.errorCode !== 'NEEDS_OPERATOR') {
      await db.sentEmail.update({ where: { id: s.id }, data: { errorCode: 'NEEDS_OPERATOR' } });
      await deps.notifier
        .notify({
          severity: 'warning',
          action: 'email.uncertain',
          clientId: s.clientId,
          title: `Unconfirmed send from ${s.mailbox.email} to ${s.toEmail}`,
          detail:
            (control ? 'The Sent-folder lookup could not find a known-sent message either, so its "not found" is not trusted.' : 'There is no earlier sent message to check the Sent-folder lookup against.') +
            ` Check the mailbox, then POST /clients/${s.clientId}/sent-emails/${s.id}/resolve with {"sent": true|false}.`,
        })
        .catch(() => undefined);
    }
  }
  return result;
}
