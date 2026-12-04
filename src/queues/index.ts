import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { QUEUE_CONFIG, SCHEDULES, type QueueName } from './config.js';
import type { JobPayloads } from './jobs.js';

/** BullMQ workers use blocking commands and require maxRetriesPerRequest: null. */
export function createRedis(): Redis {
  return new Redis(env().REDIS_URL, { maxRetriesPerRequest: null });
}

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
    connection ??= createRedis();
    queue = new Queue(name, { connection, defaultJobOptions: defaultJobOptions(name) });
    queues.set(name, queue);
  }
  return queue as unknown as Queue<JobPayloads[N]>;
}

/** Idempotent: safe to call on every scheduler start. */
export async function registerSchedules(): Promise<void> {
  for (const s of SCHEDULES) {
    await getQueue(s.queue).upsertJobScheduler(s.id, { every: s.everyMs }, { name: s.name, data: {} });
  }
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  await connection?.quit();
  connection = undefined;
}

export * from './config.js';
export * from './jobs.js';
