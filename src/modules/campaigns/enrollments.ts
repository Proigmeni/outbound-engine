import { inTenantTx, type Tenant } from '../../db/tenant.js';
import { NotFoundError, PreconditionError } from '../../lib/errors.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { releaseReservation } from '../sending/release.js';

const ENROLLABLE_CAMPAIGN = ['DRAFT', 'ACTIVE', 'PAUSED'] as const;

export interface EnrollResult {
  enrollmentIds: string[];
  skipped: Array<{ leadId: string; reason: string }>;
}

/**
 * Puts RESEARCHED leads into a campaign: one DRAFTING enrollment per lead, lead
 * becomes ENROLLED. Leads in any other state are skipped with a reason. The caller
 * queues drafting for the returned enrollments.
 */
export async function enrollLeads(t: Tenant, campaignId: string, leadIds: string[], actor: Actor): Promise<EnrollResult> {
  return inTenantTx(t, async ({ db, clientId }) => {
    const campaign = await db.campaign.findUnique({ where: { id: campaignId }, include: { _count: { select: { steps: true } } } });
    if (!campaign) throw new NotFoundError('Campaign');
    if (!(ENROLLABLE_CAMPAIGN as readonly string[]).includes(campaign.status)) {
      throw new PreconditionError(`Cannot enroll leads in a ${campaign.status} campaign`);
    }
    if (campaign._count.steps === 0) throw new PreconditionError('The campaign has no sequence steps yet');

    const unique = [...new Set(leadIds)];
    const leads = await db.lead.findMany({ where: { id: { in: unique } }, select: { id: true, status: true } });
    const byId = new Map(leads.map((l) => [l.id, l]));
    const skipped: EnrollResult['skipped'] = [];
    const eligible: string[] = [];
    for (const id of unique) {
      const lead = byId.get(id);
      if (!lead) skipped.push({ leadId: id, reason: 'not found' });
      else if (lead.status !== 'RESEARCHED') skipped.push({ leadId: id, reason: `lead is ${lead.status}` });
      else eligible.push(id);
    }
    if (eligible.length === 0) return { enrollmentIds: [], skipped };

    const created = await db.campaignEnrollment.createManyAndReturn({
      data: eligible.map((leadId) => ({ clientId, campaignId, leadId, status: 'DRAFTING' as const, nextStep: 1 })),
      skipDuplicates: true,
      select: { id: true, leadId: true },
    });
    await db.lead.updateMany({ where: { id: { in: created.map((c) => c.leadId) }, status: 'RESEARCHED' }, data: { status: 'ENROLLED' } });
    for (const id of eligible.filter((id) => !created.some((c) => c.leadId === id))) {
      skipped.push({ leadId: id, reason: 'already enrolled in this campaign' });
    }

    if (created.length > 0) {
      await recordAudit(db, {
        actor,
        action: 'leads.enrolled',
        entityType: 'Campaign',
        entityId: campaignId,
        metadata: { enrolled: created.length, skipped: skipped.length },
      });
    }
    return { enrollmentIds: created.map((c) => c.id), skipped };
  });
}

const ENDED = ['REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'COMPLETED', 'CANCELLED'];

/** Operator stop: the enrollment sends nothing more. A pending reservation is released. */
export async function cancelEnrollment(t: Tenant, enrollmentId: string, reason: string, actor: Actor, now: Date) {
  return inTenantTx(t, async ({ db }) => {
    const e = await db.campaignEnrollment.findUnique({ where: { id: enrollmentId } });
    if (!e) throw new NotFoundError('Enrollment');
    if (ENDED.includes(e.status)) throw new PreconditionError(`The enrollment has already ended (${e.status})`);
    if (e.reservedAt && e.mailboxId) {
      const client = await db.client.findFirstOrThrow({ select: { timezone: true } });
      await releaseReservation(db, e, e.mailboxId, client.timezone, now, { dueAgain: false });
    }
    const updated = await db.campaignEnrollment.update({
      where: { id: enrollmentId },
      data: { status: 'CANCELLED', statusReason: reason, nextSendAt: null, reservedAt: null },
    });
    await recordAudit(db, { actor, action: 'enrollment.cancelled', entityType: 'CampaignEnrollment', entityId: enrollmentId, reason, before: { status: e.status } });
    return updated;
  });
}
