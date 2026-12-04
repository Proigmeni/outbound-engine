import type { TenantTx } from '../../db/tenant.js';
import { PreconditionError } from '../../lib/errors.js';
import { recordAudit, type Actor } from '../audit/index.js';

const TERMINAL = ['REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'COMPLETED', 'CANCELLED'];

/**
 * An enrollment starts sending only once its step 1 draft is APPROVED.
 * DRAFTING → ACTIVE with nextSendAt = now; the scheduler applies the send window.
 */
export async function activateIfReady(db: TenantTx, enrollmentId: string, actor: Actor, now: Date): Promise<boolean> {
  const step1 = await db.emailDraft.findUnique({ where: { enrollmentId_stepNumber: { enrollmentId, stepNumber: 1 } }, select: { status: true } });
  if (step1?.status !== 'APPROVED') return false;
  const res = await db.campaignEnrollment.updateMany({
    where: { id: enrollmentId, status: 'DRAFTING' },
    data: { status: 'ACTIVE', nextStep: 1, nextSendAt: now },
  });
  if (res.count === 0) return false;
  await recordAudit(db, { actor, action: 'enrollment.activated', entityType: 'CampaignEnrollment', entityId: enrollmentId });
  return true;
}

/** Step 1 was un-approved before it went out: stop the enrollment from sending. */
export async function deactivateIfUnsent(db: TenantTx, enrollmentId: string, actor: Actor): Promise<boolean> {
  const sent = await db.sentEmail.count({ where: { enrollmentId } });
  if (sent > 0) return false;
  const res = await db.campaignEnrollment.updateMany({
    where: { id: enrollmentId, status: 'ACTIVE' },
    data: { status: 'DRAFTING', nextSendAt: null },
  });
  if (res.count === 0) return false;
  await recordAudit(db, {
    actor,
    action: 'enrollment.deactivated',
    entityType: 'CampaignEnrollment',
    entityId: enrollmentId,
    reason: 'step 1 draft no longer approved',
  });
  return true;
}

/** A draft can change only while its step has not been sent and the sequence is still live. */
export async function assertDraftMutable(
  db: TenantTx,
  draft: { id: string; status: string; enrollmentId: string; stepNumber: number },
): Promise<void> {
  if (draft.status === 'SENT') throw new PreconditionError('This draft has already been sent');
  const sent = await db.sentEmail.findUnique({
    where: { enrollmentId_stepNumber: { enrollmentId: draft.enrollmentId, stepNumber: draft.stepNumber } },
    select: { id: true },
  });
  if (sent) throw new PreconditionError('This step has already been sent');
  const enrollment = await db.campaignEnrollment.findUniqueOrThrow({ where: { id: draft.enrollmentId }, select: { status: true } });
  if (TERMINAL.includes(enrollment.status)) {
    throw new PreconditionError(`The sequence has ended (${enrollment.status}); its drafts can no longer change`);
  }
}
