import { inTenantTx, type Tenant } from '../../db/tenant.js';
import { NotFoundError, PreconditionError, ValidationError } from '../../lib/errors.js';
import { assertTransition, type Transitions } from '../../lib/state-machine.js';
import { changedFields, recordAudit, type Actor } from '../audit/index.js';
import {
  MAX_STEPS,
  type CampaignStatusInput,
  type CreateCampaignInput,
  type StepInput,
  type UpdateCampaignInput,
  type UpdateStepInput,
} from './schemas.js';

type CampaignStatus = 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'ARCHIVED';

export const CAMPAIGN_TRANSITIONS: Transitions<CampaignStatus> = {
  DRAFT: ['ACTIVE', 'ARCHIVED'],
  ACTIVE: ['PAUSED', 'COMPLETED'],
  PAUSED: ['ACTIVE', 'COMPLETED', 'ARCHIVED'],
  COMPLETED: ['ARCHIVED'],
  ARCHIVED: [],
};

const EDITABLE: readonly CampaignStatus[] = ['DRAFT', 'ACTIVE', 'PAUSED'];

/**
 * Step 1 goes out with no delay; every follow-up waits at least one business day.
 * Steps are always numbered 1..n with no gaps.
 */
export function validateStepDelays(delays: number[]): void {
  const issues = delays.flatMap((d, i) => {
    if (i === 0 && d !== 0) return [{ path: `steps.0.delayDays`, message: 'Step 1 must have delayDays 0' }];
    if (i > 0 && d < 1) return [{ path: `steps.${i}.delayDays`, message: 'Follow-ups must wait at least 1 day' }];
    return [];
  });
  if (issues.length > 0) throw new ValidationError('Invalid sequence steps', { issues });
}

const withSteps = { steps: { orderBy: { stepNumber: 'asc' as const } } };

async function loadCampaign(db: Tenant['db'], campaignId: string) {
  const campaign = await db.campaign.findUnique({ where: { id: campaignId }, include: withSteps });
  if (!campaign) throw new NotFoundError('Campaign');
  return campaign;
}

export async function createCampaign(t: Tenant, input: CreateCampaignInput, actor: Actor) {
  const { steps = [], ...fields } = input;
  if (steps.length > 0) validateStepDelays(steps.map((s) => s.delayDays));

  return inTenantTx(t, async ({ db, clientId }) => {
    const client = await db.client.findFirst({ select: { status: true, timezone: true, requireDraftApproval: true } });
    if (!client) throw new NotFoundError('Client');
    if (client.status === 'CHURNED') throw new PreconditionError('Cannot create campaigns for a churned client');

    const campaign = await db.campaign.create({
      data: {
        ...fields,
        clientId,
        timezone: fields.timezone ?? client.timezone,
        requireApproval: fields.requireApproval ?? client.requireDraftApproval,
        status: 'DRAFT',
      },
    });
    if (steps.length > 0) {
      await db.sequenceStep.createMany({
        data: steps.map((s, i) => ({ ...s, clientId, campaignId: campaign.id, stepNumber: i + 1 })),
      });
    }
    await recordAudit(db, {
      actor,
      action: 'campaign.created',
      entityType: 'Campaign',
      entityId: campaign.id,
      after: { ...campaign, steps: steps.length },
    });
    return loadCampaign(db, campaign.id);
  });
}

export async function getCampaign(t: Tenant, campaignId: string) {
  return loadCampaign(t.db, campaignId);
}

export async function listCampaigns(
  t: Tenant,
  filter: { status?: CampaignStatus },
  page: { take: number; skip?: number; cursor?: { id: string }; orderBy: Array<Record<string, 'asc' | 'desc'>> },
) {
  return t.db.campaign.findMany({ where: filter.status ? { status: filter.status } : {}, ...page });
}

export async function updateCampaign(t: Tenant, campaignId: string, input: UpdateCampaignInput, actor: Actor) {
  return inTenantTx(t, async ({ db }) => {
    const before = await loadCampaign(db, campaignId);
    if (!EDITABLE.includes(before.status)) {
      throw new PreconditionError(`A ${before.status} campaign cannot be edited`);
    }
    const start = input.windowStartMin ?? before.windowStartMin;
    const end = input.windowEndMin ?? before.windowEndMin;
    if (start >= end) {
      throw new ValidationError('Invalid send window', {
        issues: [{ path: 'body.windowEndMin', message: 'windowStartMin must be before windowEndMin' }],
      });
    }

    const after = await db.campaign.update({ where: { id: campaignId }, data: input });
    const diff = changedFields(before, after, Object.keys(input));
    if (Object.keys(diff.after).length > 0) {
      await recordAudit(db, { actor, action: 'campaign.updated', entityType: 'Campaign', entityId: campaignId, ...diff });
    }
    return loadCampaign(db, campaignId);
  });
}

export async function setCampaignStatus(t: Tenant, campaignId: string, input: CampaignStatusInput, actor: Actor) {
  return inTenantTx(t, async ({ db }) => {
    const campaign = await loadCampaign(db, campaignId);
    assertTransition('Campaign', CAMPAIGN_TRANSITIONS, campaign.status, input.status);
    if (campaign.status === input.status) return campaign;

    if (input.status === 'ACTIVE') {
      const client = await db.client.findFirst({ select: { status: true } });
      const unmet = [
        ...(client?.status === 'ACTIVE' ? [] : ['client must be ACTIVE']),
        ...(campaign.steps.length > 0 ? [] : ['campaign needs at least one sequence step']),
      ];
      if (unmet.length > 0) throw new PreconditionError('Campaign cannot be activated', { unmet });
    }

    await db.campaign.update({ where: { id: campaignId }, data: { status: input.status } });
    await recordAudit(db, {
      actor,
      action: 'campaign.status_changed',
      entityType: 'Campaign',
      entityId: campaignId,
      reason: input.reason,
      before: { status: campaign.status },
      after: { status: input.status },
    });
    return loadCampaign(db, campaignId);
  });
}

/** Only an unused draft can be deleted; anything else is archived so its history survives. */
export async function deleteCampaign(t: Tenant, campaignId: string, actor: Actor): Promise<void> {
  await inTenantTx(t, async ({ db }) => {
    const campaign = await loadCampaign(db, campaignId);
    const enrollments = await db.campaignEnrollment.count({ where: { campaignId } });
    if (campaign.status !== 'DRAFT' || enrollments > 0) {
      throw new PreconditionError('Only a DRAFT campaign with no enrollments can be deleted; archive it instead', {
        status: campaign.status,
        enrollments,
      });
    }
    // Leads targeted at this campaign by an import simply lose the target.
    await db.lead.updateMany({ where: { targetCampaignId: campaignId }, data: { targetCampaignId: null } });
    await db.campaign.delete({ where: { id: campaignId } });
    await recordAudit(db, {
      actor,
      action: 'campaign.deleted',
      entityType: 'Campaign',
      entityId: campaignId,
      before: { name: campaign.name, steps: campaign.steps.length },
    });
  });
}

// ───────────────────────── Sequence steps ─────────────────────────

/** Drafts reference their step, so the step list is frozen once anything is enrolled. */
async function assertStructureEditable(db: Tenant['db'], campaignId: string, status: CampaignStatus): Promise<void> {
  if (status !== 'DRAFT') {
    throw new PreconditionError(
      'Steps can only be added, removed or replaced while the campaign is DRAFT; edit step content instead',
      { status },
    );
  }
  const enrollments = await db.campaignEnrollment.count({ where: { campaignId } });
  if (enrollments > 0) {
    throw new PreconditionError('Steps cannot be added, removed or replaced once leads are enrolled; edit step content instead', {
      enrollments,
    });
  }
}

/** Replaces the whole sequence of a DRAFT campaign. */
export async function replaceSteps(t: Tenant, campaignId: string, steps: StepInput[], actor: Actor) {
  validateStepDelays(steps.map((s) => s.delayDays));
  return inTenantTx(t, async ({ db, clientId }) => {
    const campaign = await loadCampaign(db, campaignId);
    await assertStructureEditable(db, campaignId, campaign.status);
    await db.sequenceStep.deleteMany({ where: { campaignId } });
    await db.sequenceStep.createMany({
      data: steps.map((s, i) => ({ ...s, clientId, campaignId, stepNumber: i + 1 })),
    });
    await recordAudit(db, {
      actor,
      action: 'campaign.steps_replaced',
      entityType: 'Campaign',
      entityId: campaignId,
      before: { steps: campaign.steps.length },
      after: { steps: steps.length },
    });
    return (await loadCampaign(db, campaignId)).steps;
  });
}

/** Appends a step to a DRAFT campaign. */
export async function addStep(t: Tenant, campaignId: string, step: StepInput, actor: Actor) {
  return inTenantTx(t, async ({ db, clientId }) => {
    const campaign = await loadCampaign(db, campaignId);
    await assertStructureEditable(db, campaignId, campaign.status);
    if (campaign.steps.length >= MAX_STEPS) {
      throw new PreconditionError(`A campaign has at most ${MAX_STEPS} steps`);
    }
    validateStepDelays([...campaign.steps.map((s) => s.delayDays), step.delayDays]);
    const created = await db.sequenceStep.create({
      data: { ...step, clientId, campaignId, stepNumber: campaign.steps.length + 1 },
    });
    await recordAudit(db, {
      actor,
      action: 'campaign.step_added',
      entityType: 'SequenceStep',
      entityId: created.id,
      after: { campaignId, stepNumber: created.stepNumber },
    });
    return created;
  });
}

/** Edits step content. Allowed while DRAFT, ACTIVE or PAUSED; affects drafts generated from now on. */
export async function updateStep(t: Tenant, campaignId: string, stepNumber: number, input: UpdateStepInput, actor: Actor) {
  return inTenantTx(t, async ({ db }) => {
    const campaign = await loadCampaign(db, campaignId);
    if (!EDITABLE.includes(campaign.status)) {
      throw new PreconditionError(`Steps of a ${campaign.status} campaign cannot be edited`);
    }
    const before = campaign.steps.find((s) => s.stepNumber === stepNumber);
    if (!before) throw new NotFoundError('Sequence step');
    if (input.delayDays !== undefined) {
      validateStepDelays(campaign.steps.map((s) => (s.stepNumber === stepNumber ? input.delayDays! : s.delayDays)));
    }

    const after = await db.sequenceStep.update({ where: { id: before.id }, data: input });
    const diff = changedFields(before, after, Object.keys(input));
    if (Object.keys(diff.after).length > 0) {
      await recordAudit(db, { actor, action: 'campaign.step_updated', entityType: 'SequenceStep', entityId: before.id, ...diff });
    }
    return after;
  });
}

/** Removes a step from a DRAFT campaign and renumbers the ones after it. */
export async function deleteStep(t: Tenant, campaignId: string, stepNumber: number, actor: Actor): Promise<void> {
  await inTenantTx(t, async ({ db }) => {
    const campaign = await loadCampaign(db, campaignId);
    await assertStructureEditable(db, campaignId, campaign.status);
    const step = campaign.steps.find((s) => s.stepNumber === stepNumber);
    if (!step) throw new NotFoundError('Sequence step');

    const remaining = campaign.steps.filter((s) => s.stepNumber !== stepNumber);
    validateStepDelays(remaining.map((s) => s.delayDays));

    await db.sequenceStep.delete({ where: { id: step.id } });
    // Ascending order keeps (campaignId, stepNumber) unique at every point.
    for (const s of remaining.filter((r) => r.stepNumber > stepNumber)) {
      await db.sequenceStep.update({ where: { id: s.id }, data: { stepNumber: s.stepNumber - 1 } });
    }
    await recordAudit(db, {
      actor,
      action: 'campaign.step_removed',
      entityType: 'SequenceStep',
      entityId: step.id,
      before: { campaignId, stepNumber },
    });
  });
}
