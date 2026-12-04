import type { Job } from 'bullmq';
import type { JobPayloads, QueueName } from '../queues/index.js';

export type Processor<N extends QueueName> = (job: Job<JobPayloads[N]>) => Promise<unknown>;

/**
 * Queue → processor registry. Each processor should be a thin wrapper that calls
 * into src/modules/*; keep business logic out of this folder.
 * Queues without an entry fail their jobs with "not implemented".
 */
export const processors: { [N in QueueName]?: Processor<N> } = {};
