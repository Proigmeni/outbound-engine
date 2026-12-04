import { z } from 'zod';
import { inTenantTx, type Tenant, type TenantTx } from '../../db/tenant.js';
import { NotFoundError, PreconditionError, ValidationError } from '../../lib/errors.js';
import { changedFields, recordAudit, type Actor } from '../audit/index.js';
import { activateIfReady, assertDraftMutable, deactivateIfUnsent } from './lifecycle.js';
import { cleanText, validateDraft } from './validate.js';

export const editDraftSchema = z
  .object({
    subject: z.string().max(200).nullable().optional(),
    bodyText: z.string().min(1).max(6_000).optional(),
    /** Approve in the same call. */
    approve: z.boolean().optional(),
  })
  .refine((v) => v.subject !== undefined || v.bodyText !== undefined, 'Provide subject or bodyText');

export const rejectDraftSchema = z.object({ reason: z.string().trim().min(1).max(1000) });
export const regenerateDraftSchema = z.object({ guidance: z.string().trim().max(1000).optional() });
export const bulkApproveSchema = z.object({ draftIds: z.array(z.uuid()).min(1).max(500) });
export const listDraftsQuery = z.object({
  status: z.enum(['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SENT']).optional(),
  campaignId: z.uuid().optional(),
  enrollmentId: z.uuid().optional(),
});

async function loadDraft(db: TenantTx, draftId: string) {
  const draft = await db.emailDraft.findUnique({ where: { id: draftId }, include: { sequenceStep: { select: { maxWords: true } } } });
  if (!draft) throw new NotFoundError('Draft');
  return { ...draft, maxWords: draft.sequenceStep?.maxWords ?? 125 };
}

/**
 * Approves a draft after re-running validation: nothing that breaks the rules
 * (word limit, plain text, no links) can be APPROVED. Approving step 1 activates
 * the enrollment.
 */
export async function approveDraft(t: Tenant, draftId: string, actor: Actor, now: Date) {
  return inTenantTx(t, async ({ db }) => {
    const draft = await loadDraft(db, draftId);
    if (draft.status === 'APPROVED') return draft;
    await assertDraftMutable(db, draft);
    const issues = validateDraft(draft);
    if (issues.length > 0) throw new PreconditionError('The draft breaks the drafting rules; edit or regenerate it first', { issues });

    const updated = await db.emailDraft.update({
      where: { id: draftId },
      data: { status: 'APPROVED', reviewedBy: actor.id ?? actor.type, reviewedAt: now, rejectionReason: null },
    });
    await recordAudit(db, { actor, action: 'draft.approved', entityType: 'EmailDraft', entityId: draftId, before: { status: draft.status } });
    if (draft.stepNumber === 1) await activateIfReady(db, draft.enrollmentId, actor, now);
    return updated;
  });
}

export async function bulkApproveDrafts(t: Tenant, draftIds: string[], actor: Actor, now: Date) {
  const approved: string[] = [];
  const failed: Array<{ draftId: string; error: string; details?: unknown }> = [];
  for (const id of draftIds) {
    try {
      await approveDraft(t, id, actor, now);
      approved.push(id);
    } catch (err) {
      failed.push({ draftId: id, error: (err as Error).message, ...((err as { details?: unknown }).details ? { details: (err as { details?: unknown }).details } : {}) });
    }
  }
  return { approved, failed };
}

export async function rejectDraft(t: Tenant, draftId: string, reason: string, actor: Actor, now: Date) {
  return inTenantTx(t, async ({ db }) => {
    const draft = await loadDraft(db, draftId);
    await assertDraftMutable(db, draft);
    const updated = await db.emailDraft.update({
      where: { id: draftId },
      data: { status: 'REJECTED', rejectionReason: reason, reviewedBy: actor.id ?? actor.type, reviewedAt: now },
    });
    await recordAudit(db, { actor, action: 'draft.rejected', entityType: 'EmailDraft', entityId: draftId, reason, before: { status: draft.status } });
    if (draft.stepNumber === 1) await deactivateIfUnsent(db, draft.enrollmentId, actor);
    return updated;
  });
}

/**
 * Operator edit. The edited text must pass validation (400 otherwise). The draft
 * goes back to PENDING_APPROVAL unless `approve` is set.
 */
export async function editDraft(t: Tenant, draftId: string, input: z.infer<typeof editDraftSchema>, actor: Actor, now: Date) {
  return inTenantTx(t, async ({ db }) => {
    const draft = await loadDraft(db, draftId);
    await assertDraftMutable(db, draft);
    const subject = input.subject !== undefined ? (input.subject === null ? null : cleanText(input.subject)) : draft.subject;
    const bodyText = input.bodyText !== undefined ? cleanText(input.bodyText) : draft.bodyText;
    const issues = validateDraft({ stepNumber: draft.stepNumber, subject, bodyText, maxWords: draft.maxWords });
    if (issues.length > 0) {
      throw new ValidationError('The edited draft breaks the drafting rules', {
        issues: issues.map((i) => ({ path: `body.${i.field === 'body' ? 'bodyText' : 'subject'}`, message: i.message })),
      });
    }

    const approve = input.approve === true;
    const updated = await db.emailDraft.update({
      where: { id: draftId },
      data: {
        subject,
        bodyText,
        status: approve ? 'APPROVED' : 'PENDING_APPROVAL',
        rejectionReason: null,
        reviewedBy: approve ? (actor.id ?? actor.type) : null,
        reviewedAt: approve ? now : null,
      },
    });
    await recordAudit(db, {
      actor,
      action: 'draft.edited',
      entityType: 'EmailDraft',
      entityId: draftId,
      ...changedFields({ subject: draft.subject, bodyText: draft.bodyText, status: draft.status }, { subject, bodyText, status: updated.status }),
    });
    if (draft.stepNumber === 1) {
      if (approve) await activateIfReady(db, draft.enrollmentId, actor, now);
      else await deactivateIfUnsent(db, draft.enrollmentId, actor);
    }
    return updated;
  });
}
