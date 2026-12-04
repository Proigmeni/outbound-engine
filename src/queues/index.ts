import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { QUEUE_CONFIG, SCHEDULES, type QueueName } from './config.js';
import type { JobPayloads, JobQueue } from './jobs.js';

/** BullMQ workers use blocking commands and require maxRetriesPerRequest: null. */
export function createRedis(): Redis {
  return new Redis(env().REDIS_URL, { maxRetriesPerRequest: null });
}

/**
 * Producer connection (adding jobs). Fails fast while Redis is unavailable instead
 * of queueing commands forever, so an API request never hangs on it.
 */
function createProducerRedis(): Redis {
  return new Redis(env().REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 3_000 });
}

export class QueueUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueueUnavailableError';
  }
}

const ENQUEUE_TIMEOUT_MS = 5_000;

export function defaultJobOptions(name: QueueName): JobsOptions {
  const cfg = QUEUE_CONFIG[name];
  return {
    attempts: cfg.attempts,
    ...(cfg.backoffMs ? { backoff: { type: 'exponential', delay: cfg.backoffMs } } : {}),
    removeOnComplete: cfg.ephemeral ? true : { age: 24 * 3600, count: 1000 },
    removeOnFail: cfg.ephemeral ? true : { age: 7 * 24 * 3600 },
  };
}

const queues = new Map<QueueName, Queue>();
let connection: Redis | undefined;

export function getQueue<N extends QueueName>(name: N): Queue<JobPayloads[N]> {
  let queue = queues.get(name);
  if (!queue) {
    connection ??= createProducerRedis();
    queue = new Queue(name, { connection, defaultJobOptions: defaultJobOptions(name) });
    queues.set(name, queue);
  }
  return queue as unknown as Queue<JobPayloads[N]>;
}

/**
 * Idempotent: safe to call on every scheduler start. Only schedules accepted by
 * `include` are registered (e.g. those whose queue has a processor yet); any other
 * scheduler left over from an earlier deploy is removed.
 */
export async function registerSchedules(include: (s: (typeof SCHEDULES)[number]) => boolean = () => true): Promise<void> {
  for (const s of SCHEDULES) {
    const queue = getQueue(s.queue);
    if (include(s)) await queue.upsertJobScheduler(s.id, { every: s.everyMs }, { name: s.name, data: {} });
    else await queue.removeJobScheduler(s.id);
  }
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  await connection?.quit();
  connection = undefined;
}

/** BullMQ-backed JobQueue with each queue's default retry/retention options. */
export const bullJobQueue: JobQueue = {
  async enqueue(queue, name, data, opts) {
    const q = getQueue(queue) as unknown as Queue;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new QueueUnavailableError(`Timed out adding a job to ${queue}`)), ENQUEUE_TIMEOUT_MS);
    });
    try {
      await Promise.race([q.add(name, data, opts?.jobId ? { jobId: opts.jobId } : {}), timeout]);
    } catch (err) {
      throw err instanceof QueueUnavailableError ? err : new QueueUnavailableError(`Could not add a job to ${queue}: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  },
};

export * from './config.js';
export * from './jobs.js';
