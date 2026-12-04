import { Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import {
  QUEUE_CONFIG,
  closeQueues,
  createRedis,
  registerSchedules,
  type QueueName,
} from '../queues/index.js';
import { db } from '../db/client.js';
import { depsFromEnv } from '../deps.js';
import { buildProcessors, hasMaintenanceTask } from './processors.js';

/**
 * Worker entrypoint. One process runs one group (WORKER_GROUP), so sending,
 * IMAP polling and LLM work scale independently. WORKER_GROUP=all is for local dev.
 */
async function main(): Promise<void> {
  const group = env().WORKER_GROUP;
  const processors = buildProcessors(depsFromEnv());
  const names = (Object.keys(QUEUE_CONFIG) as QueueName[]).filter(
    (name) => group === 'all' || QUEUE_CONFIG[name].group === group,
  );

  const workers = names.map((name) => {
    const cfg = QUEUE_CONFIG[name];
    const processor = processors[name] as ((job: Job) => Promise<unknown>) | undefined;
    const worker = new Worker(
      name,
      async (job: Job) => {
        if (!processor) throw new Error(`No processor registered for queue "${name}"`);
        return processor(job);
      },
      {
        connection: createRedis(),
        concurrency: cfg.concurrency,
        ...(cfg.limiter ? { limiter: cfg.limiter } : {}),
      },
    );
    worker.on('failed', (job, err) => {
      logger.error({ queue: name, jobId: job?.id, attempt: job?.attemptsMade, err }, 'job failed');
    });
    worker.on('error', (err) => logger.error({ queue: name, err }, 'worker error'));
    return worker;
  });

  // Only schedule what this build can process; leftovers from earlier deploys are removed.
  if (group === 'all' || group === 'scheduler') {
    await registerSchedules((s) => processors[s.queue] !== undefined && (s.queue !== 'maintenance' || hasMaintenanceTask(s.name)));
  }
  logger.info({ group, queues: names }, 'workers started');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down workers');
    await Promise.all(workers.map((w) => w.close()));
    await closeQueues();
    await db().$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
