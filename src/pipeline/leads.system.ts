import { scopeToClient, type Tenant, type TenantTx } from '../db/tenant.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { Deps } from '../deps.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { Actor } from '../modules/audit/index.js';
import { enrollLeads } from '../modules/campaigns/index.js';
import { QUEUES } from '../queues/config.js';
import type { JobQueue } from '../queues/jobs.js';

/**
 * Lead pipeline orchestration: what runs after what.
 *   import (API) → lead-verify (batches) → lead-icp-score → lead-research
 *     → enroll in the lead's target campaign, if it has one → draft-generate
 * Modules do the work and report what happened; this layer queues the next stage.
 * Every stage is idempotent (writes are conditional on the current status), so
 * queueing something twice costs at most a repeated external call.
 */

export async function queueVerification(jobs: JobQueue, clientId: string, leadIds: string[], batchSize: number): Promise<number> {
  let queued = 0;
  for (let i = 0; i < leadIds.length; i += batchSize) {
    await jobs.enqueue(QUEUES.leadVerify, 'verify', { clientId, leadIds: leadIds.slice(i, i + batchSize) });
    queued++;
  }
  return queued;
}

export async function queueScoring(jobs: JobQueue, clientId: string, leadIds: string[]): Promise<void> {
  for (const leadId of leadIds) await jobs.enqueue(QUEUES.leadIcpScore, 'score', { clientId, leadId });
}

export async function queueResearch(jobs: JobQueue, clientId: string, leadIds: string[]): Promise<void> {
  for (const leadId of leadIds) await jobs.enqueue(QUEUES.leadResearch, 'research', { clientId, leadId });
}

export async function queueDrafting(jobs: JobQueue, clientId: string, enrollmentIds: string[]): Promise<void> {
  for (const enrollmentId of enrollmentIds) await jobs.enqueue(QUEUES.draftGenerate, 'draft', { clientId, enrollmentId });
}

const PIPELINE: Actor = { type: 'SYSTEM', id: 'lead-pipeline' };

/**
 * After research: a lead imported with a target campaign joins it and is queued for
 * drafting. Returns null when that is not possible yet (no target, campaign ended,
 * campaign has no steps); the lead stays RESEARCHED and the sweep retries later.
 */
export async function enrollIntoTarget(t: Tenant, deps: Pick<Deps, 'jobs'>, leadId: string): Promise<string | null> {
  const lead = await t.db.lead.findUnique({ where: { id: leadId }, select: { status: true, targetCampaignId: true } });
  if (!lead?.targetCampaignId || lead.status !== 'RESEARCHED') return null;
  let enrollmentIds: string[];
  try {
    ({ enrollmentIds } = await enrollLeads(t, lead.targetCampaignId, [leadId], PIPELINE));
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) return null;
    throw err;
  }
  await queueDrafting(deps.jobs, t.clientId, enrollmentIds);
  return enrollmentIds[0] ?? null;
}

const STUCK_AFTER_MS = 30 * 60 * 1000;
const GIVE_UP_AFTER_MS = 48 * 60 * 60 * 1000;

export interface RequeueCounts {
  verify: number;
  score: number;
  research: number;
  enroll: number;
  draft: number;
}

type SweepDeps = Pick<Deps, 'jobs' | 'verifier' | 'now'>;

/**
 * Re-queues work stuck for over 30 minutes (a lost job, or retries exhausted on a
 * provider outage): leads in NEW, VERIFIED, QUALIFIED, or RESEARCHED with a target
 * campaign, and DRAFTING enrollments without drafts. Items older than 48 hours are
 * left for the operator's requeue endpoint, so a permanently failing provider does
 * not spend money forever. Touches updatedAt so nothing is re-queued twice in 30 minutes.
 */
export async function sweepLeadPipeline(db: PrismaClient, deps: SweepDeps): Promise<RequeueCounts> {
  const now = deps.now().getTime();
  const window = { updatedAt: { lt: new Date(now - STUCK_AFTER_MS) }, createdAt: { gt: new Date(now - GIVE_UP_AFTER_MS) } };
  const leads = await db.lead.findMany({
    where: {
      ...window,
      OR: [{ status: { in: ['NEW', 'VERIFIED', 'QUALIFIED'] } }, { status: 'RESEARCHED', targetCampaignId: { not: null } }],
    },
    select: { id: true, clientId: true, status: true },
    take: 5_000,
  });
  const enrollments = await db.campaignEnrollment.findMany({
    where: { ...window, status: 'DRAFTING', drafts: { none: {} } },
    select: { id: true, clientId: true },
    take: 5_000,
  });
  return requeue((clientId) => ({ db: scopeToClient(db, clientId), clientId }), deps, leads, enrollments);
}

/** Operator action: re-queue all of one client's unfinished pipeline work, whatever its age. */
export async function requeueClientLeads(t: Tenant, deps: SweepDeps): Promise<RequeueCounts> {
  const leads = await t.db.lead.findMany({
    where: { OR: [{ status: { in: ['NEW', 'VERIFIED', 'QUALIFIED'] } }, { status: 'RESEARCHED', targetCampaignId: { not: null } }] },
    select: { id: true, clientId: true, status: true },
  });
  const enrollments = await t.db.campaignEnrollment.findMany({
    where: { status: 'DRAFTING', drafts: { none: {} } },
    select: { id: true, clientId: true },
  });
  return requeue(() => t, deps, leads, enrollments);
}

async function requeue(
  tenantOf: (clientId: string) => Tenant,
  deps: SweepDeps,
  leads: Array<{ id: string; clientId: string; status: string }>,
  enrollments: Array<{ id: string; clientId: string }>,
): Promise<RequeueCounts> {
  const counts: RequeueCounts = { verify: 0, score: 0, research: 0, enroll: 0, draft: 0 };
  const clientIds = new Set([...leads.map((l) => l.clientId), ...enrollments.map((e) => e.clientId)]);

  for (const clientId of clientIds) {
    try {
      await requeueClient(tenantOf(clientId), deps, leads, enrollments, counts);
    } catch (err) {
      // One client's problem must not stop the sweep for every other client.
      logger.error({ err, clientId }, 'pipeline sweep failed for client');
    }
  }
  return counts;
}

async function requeueClient(
  t: Tenant,
  deps: SweepDeps,
  leads: Array<{ id: string; clientId: string; status: string }>,
  enrollments: Array<{ id: string; clientId: string }>,
  counts: RequeueCounts,
): Promise<void> {
  const clientId = t.clientId;
  const mine = leads.filter((l) => l.clientId === clientId);
  const byStatus = (s: string) => mine.filter((l) => l.status === s).map((l) => l.id);
  const drafts = enrollments.filter((e) => e.clientId === clientId).map((e) => e.id);
  await touch(t.db, mine.map((l) => l.id), drafts, deps.now());

  await queueVerification(deps.jobs, clientId, byStatus('NEW'), deps.verifier.maxBatchSize);
  await queueScoring(deps.jobs, clientId, byStatus('VERIFIED'));
  await queueResearch(deps.jobs, clientId, byStatus('QUALIFIED'));
  await queueDrafting(deps.jobs, clientId, drafts);
  for (const leadId of byStatus('RESEARCHED')) {
    if (await enrollIntoTarget(t, deps, leadId)) counts.enroll++;
  }
  counts.verify += byStatus('NEW').length;
  counts.score += byStatus('VERIFIED').length;
  counts.research += byStatus('QUALIFIED').length;
  counts.draft += drafts.length;
}

async function touch(db: TenantTx, leadIds: string[], enrollmentIds: string[], now: Date): Promise<void> {
  if (leadIds.length > 0) await db.lead.updateMany({ where: { id: { in: leadIds } }, data: { updatedAt: now } });
  if (enrollmentIds.length > 0) await db.campaignEnrollment.updateMany({ where: { id: { in: enrollmentIds } }, data: { updatedAt: now } });
}
