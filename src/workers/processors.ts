import { UnrecoverableError, type Job } from 'bullmq';
import { tenantFor } from '../db/tenant.js';
import { db } from '../db/client.js';
import type { Deps } from '../deps.js';
import { logger } from '../lib/logger.js';
import { checkDomainDns, promoteWarmedMailboxes, recheckDomains } from '../modules/infra/index.js';
import { generateDrafts } from '../modules/drafting/index.js';
import { scoreLead, verifyLeads } from '../modules/leads/index.js';
import { researchLead } from '../modules/research/index.js';
import { runSendTick } from '../modules/scheduling/index.js';
import { handoffReply, markHandoffFailed } from '../modules/handoff/index.js';
import { evaluateBounceRates } from '../modules/health/index.js';
import { listPollableMailboxes, pollMailbox, processInbound } from '../modules/inbound/index.js';
import { reconcileSends, sendStep } from '../modules/sending/index.js';
import { sweepInbound } from '../pipeline/inbound.system.js';
import { enrollIntoTarget, queueResearch, queueScoring, sweepLeadPipeline } from '../pipeline/leads.system.js';
import { QUEUES, jobIds, type JobPayloads, type QueueName } from '../queues/index.js';

export type Processor<N extends QueueName> = (job: Job<JobPayloads[N]>) => Promise<unknown>;
export type Processors = { [N in QueueName]?: Processor<N> };

/**
 * Queue → processor registry. Each processor is a thin wrapper around src/modules;
 * keep business logic out of this folder. Queues without an entry fail their jobs.
 */
const MAINTENANCE_TASKS = ['warmup-promotion', 'dns-recheck', 'lead-pipeline-sweep', 'send-reconciler', 'bounce-breaker', 'inbound-sweep'];

export function hasMaintenanceTask(name: string): boolean {
  return MAINTENANCE_TASKS.includes(name);
}

export function buildProcessors(deps: Deps): Processors {
  const maintenance: Record<string, () => Promise<unknown>> = {
    'warmup-promotion': () => promoteWarmedMailboxes(db(), deps),
    'dns-recheck': () => recheckDomains(db(), deps),
    'lead-pipeline-sweep': () => sweepLeadPipeline(db(), deps),
    'send-reconciler': () => reconcileSends(db(), deps),
    'bounce-breaker': () => evaluateBounceRates(db(), deps),
    'inbound-sweep': () => sweepInbound(db(), deps),
  };

  return {
    [QUEUES.dnsCheck]: async (job) => (await checkDomainDns(tenantFor(job.data.clientId), deps, job.data.domainId)).report.ok,

    [QUEUES.leadVerify]: async (job) => {
      const outcome = await verifyLeads(tenantFor(job.data.clientId), deps, job.data.leadIds);
      await queueScoring(deps.jobs, job.data.clientId, outcome.verified);
      // Throwing makes BullMQ retry the job; only leads still NEW (the unanswered ones) are re-verified.
      if (outcome.unanswered.length > 0) {
        throw new Error(`verifier gave no answer for ${outcome.unanswered.length} of ${job.data.leadIds.length} leads`);
      }
      return { ...outcome, verified: outcome.verified.length };
    },

    [QUEUES.leadIcpScore]: async (job) => {
      const outcome = await scoreLead(tenantFor(job.data.clientId), deps, job.data.leadId);
      if (outcome.status === 'QUALIFIED') await queueResearch(deps.jobs, job.data.clientId, [job.data.leadId]);
      return outcome;
    },

    [QUEUES.leadResearch]: async (job) => {
      const t = tenantFor(job.data.clientId);
      const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      const outcome = await researchLead(t, deps, job.data.leadId, { finalAttempt });
      const enrollmentId = outcome.status === 'RESEARCHED' ? await enrollIntoTarget(t, deps, job.data.leadId) : null;
      return { ...outcome, enrollmentId };
    },

    [QUEUES.draftGenerate]: async (job) =>
      generateDrafts(tenantFor(job.data.clientId), deps, job.data.enrollmentId, { type: 'SYSTEM', id: 'drafter' }),

    /** Reserve slots, then queue one send per reservation (outside any transaction). */
    [QUEUES.sendTick]: async () => {
      const reservations = await runSendTick(db(), deps);
      for (const r of reservations) {
        // If this fails, the reservation is released by the send-reconciler after 15 minutes.
        await deps.jobs
          .enqueue(QUEUES.emailSend, 'send', r, { jobId: jobIds.emailSend(r.enrollmentId, r.stepNumber) })
          .catch((err) => logger.error({ err, enrollmentId: r.enrollmentId }, 'could not queue a reserved send'));
      }
      return { reserved: reservations.length };
    },

    /**
     * Only TRANSIENT SMTP failures are retried by BullMQ (rethrown); every other
     * outcome is final and recorded, so it is UnrecoverableError or a normal return.
     */
    [QUEUES.emailSend]: async (job) => {
      const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      const { clientId, ...sendJob } = job.data;
      const result = await sendStep(tenantFor(clientId), deps, sendJob, { finalAttempt });
      if (result.outcome === 'RETRY') throw new Error(`transient SMTP failure: ${result.error}`);
      if (result.outcome === 'FAILED' || result.outcome === 'UNCERTAIN') throw new UnrecoverableError(`${result.outcome}: ${result.error}`);
      return result;
    },

    /** One poll job per mailbox; the job id keeps polls of one mailbox from overlapping. */
    [QUEUES.imapFanout]: async () => {
      const mailboxes = await listPollableMailboxes(db());
      for (const m of mailboxes) {
        await deps.jobs.enqueue(QUEUES.imapPoll, 'poll', m, { jobId: jobIds.imapPoll(m.mailboxId) }).catch((err) => logger.error({ err, mailboxId: m.mailboxId }, 'could not queue a poll'));
      }
      return { mailboxes: mailboxes.length };
    },

    [QUEUES.imapPoll]: async (job) => {
      const result = await pollMailbox(tenantFor(job.data.clientId), deps, job.data.mailboxId);
      for (const id of result.stored) {
        await deps.jobs.enqueue(QUEUES.inboundProcess, 'process', { clientId: job.data.clientId, inboundMessageId: id }, { jobId: jobIds.inboundProcess(id) });
      }
      return { stored: result.stored.length, authFailed: result.authFailed ?? false };
    },

    [QUEUES.inboundProcess]: async (job) => {
      const outcome = await processInbound(tenantFor(job.data.clientId), deps, job.data.inboundMessageId);
      if (outcome.outcome === 'REPLY' && outcome.handoff) {
        await deps.jobs.enqueue(QUEUES.handoff, 'handoff', { clientId: job.data.clientId, inboundMessageId: job.data.inboundMessageId }, { jobId: jobIds.handoff(job.data.inboundMessageId) });
      }
      return outcome;
    },

    [QUEUES.handoff]: async (job) => {
      const t = tenantFor(job.data.clientId);
      const actor = { type: 'SYSTEM' as const, id: 'handoff' };
      try {
        return await handoffReply(t, deps, job.data.inboundMessageId, actor);
      } catch (err) {
        if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
          await markHandoffFailed(t, job.data.inboundMessageId, (err as Error).message, actor);
          await deps.notifier
            .notify({ severity: 'critical', action: 'reply.handoff_failed', clientId: job.data.clientId, title: 'An interested reply could not be delivered to the client', detail: (err as Error).message })
            .catch(() => undefined);
        }
        throw err;
      }
    },

    [QUEUES.maintenance]: async (job) => {
      const task = maintenance[job.name];
      if (!task) {
        // Scheduled tasks whose milestone has not landed yet (send-reconciler, bounce-breaker).
        logger.debug({ task: job.name }, 'maintenance task not implemented yet');
        return { skipped: true };
      }
      return task();
    },
  };
}
