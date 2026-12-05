import { scopeToClient } from '../db/tenant.js';
import type { Deps } from '../deps.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { logger } from '../lib/logger.js';
import { applyClassification } from '../modules/inbound/index.js';
import { QUEUES } from '../queues/config.js';

const STUCK_AFTER_MS = 10 * 60_000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** Beyond the handoff queue's own retries (8 attempts, exponential from 1 minute ≈ 4 hours). */
const HANDOFF_LOST_AFTER_MS = 5 * 60 * 60_000;

export interface InboundSweepResult {
  requeued: number;
  gaveUp: number;
  handoffsRequeued: number;
}

/**
 * Recovery for the inbound path (every 5 minutes). Replies are already matched and
 * their sequence halted when stored, so this only finishes the rest:
 *   - messages still unprocessed after 10 minutes (a lost job, or the LLM failing)
 *     are queued again; after 24 hours they are settled as OTHER and the operator
 *     is alerted, so no reply is left unread;
 *   - handoffs still PENDING well past their retry horizon (the job was never queued)
 *     are queued again.
 * Jobs are queued without the usual deterministic ids: a retained failed job would
 * otherwise block the new one.
 */
export async function sweepInbound(db: PrismaClient, deps: Pick<Deps, 'jobs' | 'now' | 'notifier'>): Promise<InboundSweepResult> {
  const now = deps.now().getTime();
  const result: InboundSweepResult = { requeued: 0, gaveUp: 0, handoffsRequeued: 0 };

  const stale = await db.inboundMessage.findMany({
    where: { processedAt: null, createdAt: { lt: new Date(now - STUCK_AFTER_MS) } },
    select: { id: true, clientId: true, createdAt: true, enrollmentId: true, fromEmail: true },
    take: 1_000,
  });
  for (const m of stale) {
    try {
      if (m.createdAt.getTime() < now - GIVE_UP_AFTER_MS) {
        const t = { db: scopeToClient(db, m.clientId), clientId: m.clientId };
        if (m.enrollmentId) {
          await applyClassification(t, m.id, { classification: 'OTHER', confidence: 0, reason: 'could not be classified for 24 hours', method: 'rule' }, { type: 'SYSTEM', id: 'inbound-sweep' }, deps.now());
        } else {
          await t.db.inboundMessage.update({ where: { id: m.id }, data: { type: 'UNMATCHED', processedAt: deps.now() } });
        }
        await deps.notifier
          .notify({ severity: 'warning', action: 'reply.needs_review', clientId: m.clientId, title: `A message from ${m.fromEmail} could not be processed automatically`, detail: `inbound ${m.id}` })
          .catch(() => undefined);
        result.gaveUp++;
      } else {
        await deps.jobs.enqueue(QUEUES.inboundProcess, 'process', { clientId: m.clientId, inboundMessageId: m.id });
        result.requeued++;
      }
    } catch (err) {
      logger.error({ err, inboundMessageId: m.id }, 'inbound sweep failed for a message');
    }
  }

  const lostHandoffs = await db.inboundMessage.findMany({
    where: { handoffStatus: 'PENDING', processedAt: { lt: new Date(now - HANDOFF_LOST_AFTER_MS) } },
    select: { id: true, clientId: true },
    take: 500,
  });
  for (const h of lostHandoffs) {
    await deps.jobs
      .enqueue(QUEUES.handoff, 'handoff', { clientId: h.clientId, inboundMessageId: h.id })
      .then(() => result.handoffsRequeued++)
      .catch((err) => logger.error({ err, inboundMessageId: h.id }, 'could not re-queue a handoff'));
  }
  return result;
}
