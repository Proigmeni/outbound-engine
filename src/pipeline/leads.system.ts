import { scopeToClient, type Tenant, type TenantTx } from '../db/tenant.js';
import type { Deps } from '../deps.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { QUEUES } from '../queues/config.js';
import type { JobQueue } from '../queues/jobs.js';

/**
 * Lead pipeline orchestration: what runs after what.
 *   import (API) → lead-verify (batches) → lead-icp-score (per lead)
 * Modules do the work and report what happened; this layer queues the next stage.
 * Every stage is idempotent (writes are conditional on the lead's current status),
 * so queueing a lead twice costs at most a repeated external call.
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

const STUCK_AFTER_MS = 30 * 60 * 1000;
const GIVE_UP_AFTER_MS = 48 * 60 * 60 * 1000;

/**
 * Re-queues leads stuck in NEW or VERIFIED (a lost job, or retries exhausted on a
 * provider outage). Leads older than 48 hours are left for the operator's requeue
 * endpoint, so a permanently failing provider does not spend money forever.
 * Touches updatedAt so the same lead is not re-queued again for 30 minutes.
 */
export async function sweepLeadPipeline(
  db: PrismaClient,
  deps: Pick<Deps, 'jobs' | 'verifier' | 'now'>,
): Promise<{ verify: number; score: number }> {
  const now = deps.now();
  const stuck = await db.lead.findMany({
    where: {
      status: { in: ['NEW', 'VERIFIED'] },
      updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) },
      createdAt: { gt: new Date(now.getTime() - GIVE_UP_AFTER_MS) },
    },
    select: { id: true, clientId: true, status: true },
    take: 5_000,
  });
  return requeue((clientId) => scopeToClient(db, clientId), deps, stuck);
}

/** Operator action: re-queue every NEW and VERIFIED lead of one client, whatever its age. */
export async function requeueClientLeads(
  t: Tenant,
  deps: Pick<Deps, 'jobs' | 'verifier' | 'now'>,
): Promise<{ verify: number; score: number }> {
  const leads = await t.db.lead.findMany({
    where: { status: { in: ['NEW', 'VERIFIED'] } },
    select: { id: true, clientId: true, status: true },
  });
  return requeue(() => t.db, deps, leads);
}

async function requeue(
  scoped: (clientId: string) => TenantTx,
  deps: Pick<Deps, 'jobs' | 'verifier' | 'now'>,
  leads: Array<{ id: string; clientId: string; status: string }>,
): Promise<{ verify: number; score: number }> {
  const byClient = new Map<string, { verify: string[]; score: string[] }>();
  for (const l of leads) {
    const entry = byClient.get(l.clientId) ?? { verify: [], score: [] };
    (l.status === 'NEW' ? entry.verify : entry.score).push(l.id);
    byClient.set(l.clientId, entry);
  }
  for (const [clientId, { verify, score }] of byClient) {
    await scoped(clientId).lead.updateMany({ where: { id: { in: [...verify, ...score] } }, data: { updatedAt: deps.now() } });
    await queueVerification(deps.jobs, clientId, verify, deps.verifier.maxBatchSize);
    await queueScoring(deps.jobs, clientId, score);
  }
  return {
    verify: leads.filter((l) => l.status === 'NEW').length,
    score: leads.filter((l) => l.status === 'VERIFIED').length,
  };
}
