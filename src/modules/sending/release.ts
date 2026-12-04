import type { TenantTx } from '../../db/tenant.js';
import { localDay } from '../../lib/zoned.js';

/**
 * Gives back a send slot that did not result in delivery: clears the reservation,
 * makes the enrollment due again now, returns the quota unit to the mailbox's
 * daily counter, and for an unsent step 1 removes the mailbox pin so another
 * mailbox can take it (unless `keepPin`: a message the server refused must not
 * hop from mailbox to mailbox, pausing each one in turn).
 */
export async function releaseReservation(
  db: TenantTx,
  e: { id: string; nextStep: number },
  mailboxId: string | null,
  timezone: string,
  now: Date,
  opts: { dueAgain?: boolean; keepPin?: boolean } = {},
): Promise<void> {
  const sentBefore = await db.sentEmail.count({ where: { enrollmentId: e.id, status: 'SENT' } });
  await db.campaignEnrollment.updateMany({
    where: { id: e.id },
    data: {
      reservedAt: null,
      ...(opts.dueAgain === false ? {} : { nextSendAt: now }),
      ...(e.nextStep === 1 && sentBefore === 0 && !opts.keepPin ? { mailboxId: null } : {}),
    },
  });
  if (mailboxId) {
    await db.mailboxDailyStat.updateMany({
      where: { mailboxId, day: localDay(now, timezone), sentCount: { gt: 0 } },
      data: { sentCount: { decrement: 1 } },
    });
  }
}
