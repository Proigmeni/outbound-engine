import type { Job } from 'bullmq';
import { tenantFor } from '../db/tenant.js';
import { db } from '../db/client.js';
import type { Deps } from '../deps.js';
import { logger } from '../lib/logger.js';
import { checkDomainDns, promoteWarmedMailboxes, recheckDomains } from '../modules/infra/index.js';
import { scoreLead, verifyLeads } from '../modules/leads/index.js';
import { queueScoring, sweepLeadPipeline } from '../pipeline/leads.system.js';
import { QUEUES, type JobPayloads, type QueueName } from '../queues/index.js';

export type Processor<N extends QueueName> = (job: Job<JobPayloads[N]>) => Promise<unknown>;
export type Processors = { [N in QueueName]?: Processor<N> };

/**
 * Queue → processor registry. Each processor is a thin wrapper around src/modules;
 * keep business logic out of this folder. Queues without an entry fail their jobs.
 */
export function buildProcessors(deps: Deps): Processors {
  const maintenance: Record<string, () => Promise<unknown>> = {
    'warmup-promotion': () => promoteWarmedMailboxes(db(), deps),
    'dns-recheck': () => recheckDomains(db(), deps),
    'lead-pipeline-sweep': () => sweepLeadPipeline(db(), deps),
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

    [QUEUES.leadIcpScore]: async (job) => scoreLead(tenantFor(job.data.clientId), deps, job.data.leadId),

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
