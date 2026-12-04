import type { Job } from 'bullmq';
import { tenantFor } from '../db/tenant.js';
import { db } from '../db/client.js';
import type { Deps } from '../deps.js';
import { logger } from '../lib/logger.js';
import { checkDomainDns, promoteWarmedMailboxes, recheckDomains } from '../modules/infra/index.js';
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
  };

  return {
    [QUEUES.dnsCheck]: async (job) => (await checkDomainDns(tenantFor(job.data.clientId), deps, job.data.domainId)).report.ok,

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
