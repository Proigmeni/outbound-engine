import { inTenantTx, type Tenant } from '../../db/tenant.js';
import { NotFoundError, PreconditionError } from '../../lib/errors.js';
import { addSendDays } from '../../lib/zoned.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { releaseReservation } from './release.js';

/**
 * Settles an UNCERTAIN send, by the reconciler (Sent-folder lookup) or by an
 * operator who checked the mailbox. `sent`: the sequence continues as if the send
 * had been recorded. Not sent: the row becomes FAILED and the step is released to
 * be sent again (the same row is reused).
 */
export async function resolveUncertain(t: Tenant, sentEmailId: string, sent: boolean, actor: Actor, now: Date, reason?: string): Promise<void> {
  await inTenantTx(t, async ({ db }) => {
    const s = await db.sentEmail.findUnique({
      where: { id: sentEmailId },
      include: { enrollment: { include: { campaign: { include: { steps: true } } } } },
    });
    if (!s) throw new NotFoundError('Sent email');
    if (s.status !== 'UNCERTAIN') throw new PreconditionError(`Only UNCERTAIN sends can be resolved; this one is ${s.status}`);
    const e = s.enrollment;
    const current = e.status === 'ACTIVE' && e.nextStep === s.stepNumber;

    if (sent) {
      await db.sentEmail.update({ where: { id: s.id }, data: { status: 'SENT', sentAt: s.claimedAt } });
      await db.emailDraft.updateMany({ where: { enrollmentId: e.id, stepNumber: s.stepNumber }, data: { status: 'SENT' } });
      if (current) {
        const next = e.campaign.steps.find((st) => st.stepNumber === s.stepNumber + 1);
        await db.campaignEnrollment.update({
          where: { id: e.id },
          data: {
            lastSentAt: s.claimedAt,
            nextStep: s.stepNumber + 1,
            ...(s.stepNumber === 1 ? { rootMessageId: s.messageId } : {}),
            ...(next ? { nextSendAt: addSendDays(now, next.delayDays, e.campaign) } : { status: 'COMPLETED', nextSendAt: null }),
          },
        });
      }
    } else {
      await db.sentEmail.update({ where: { id: s.id }, data: { status: 'FAILED', errorCode: 'NOT_SENT' } });
      if (current) {
        const client = await db.client.findFirstOrThrow({ select: { timezone: true } });
        await releaseReservation(db, e, s.mailboxId, client.timezone, now);
      }
    }
    await recordAudit(db, {
      actor,
      action: sent ? 'email.confirmed_sent' : 'email.confirmed_not_sent',
      entityType: 'SentEmail',
      entityId: s.id,
      ...(reason ? { reason } : {}),
    });
  });
}
