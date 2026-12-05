/**
 * Queue topology. See docs/ARCHITECTURE.md for the reasoning.
 *
 * Per-mailbox throttling is NOT done here: open-source BullMQ only has a global
 * per-queue limiter. Mailbox pacing lives in Postgres (Mailbox.nextAvailableAt)
 * and is enforced by the send-tick before a send job is ever enqueued.
 */
export const QUEUES = {
  infraProvision: 'infra-provision',
  dnsCheck: 'dns-check',
  leadImport: 'lead-import',
  leadVerify: 'lead-verify',
  leadIcpScore: 'lead-icp-score',
  leadResearch: 'lead-research',
  draftGenerate: 'draft-generate',
  sendTick: 'send-tick',
  emailSend: 'email-send',
  imapFanout: 'imap-fanout',
  imapPoll: 'imap-poll',
  inboundProcess: 'inbound-process',
  handoff: 'handoff',
  maintenance: 'maintenance',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
export type WorkerGroup = 'scheduler' | 'pipeline' | 'sender' | 'inbound' | 'infra';

export interface QueueConfig {
  group: WorkerGroup;
  concurrency: number;
  /** Total attempts including the first. 1 = never retried by BullMQ. */
  attempts: number;
  /** Exponential backoff base delay in ms. */
  backoffMs?: number;
  /** Global limiter across all workers of this queue. */
  limiter?: { max: number; duration: number };
  /**
   * true for jobs enqueued by a tick with a deterministic jobId. A retained job
   * with the same id makes later adds silently ignored, so these must be removed
   * on both completion and failure.
   */
  ephemeral?: boolean;
}

const SEC = 1_000;
const MIN = 60 * SEC;

export const QUEUE_CONFIG: Record<QueueName, QueueConfig> = {
  [QUEUES.infraProvision]: { group: 'infra', concurrency: 2, attempts: 5, backoffMs: 1 * MIN },
  [QUEUES.dnsCheck]: { group: 'infra', concurrency: 5, attempts: 3, backoffMs: 30 * SEC },

  [QUEUES.leadImport]: { group: 'pipeline', concurrency: 2, attempts: 3, backoffMs: 10 * SEC },
  [QUEUES.leadVerify]: { group: 'pipeline', concurrency: 2, attempts: 5, backoffMs: 30 * SEC },
  [QUEUES.leadIcpScore]: {
    group: 'pipeline',
    concurrency: 5,
    attempts: 4,
    backoffMs: 15 * SEC,
    limiter: { max: 60, duration: 1 * MIN },
  },
  [QUEUES.leadResearch]: { group: 'pipeline', concurrency: 5, attempts: 3, backoffMs: 1 * MIN },
  [QUEUES.draftGenerate]: {
    group: 'pipeline',
    concurrency: 5,
    attempts: 4,
    backoffMs: 15 * SEC,
    limiter: { max: 60, duration: 1 * MIN },
  },

  [QUEUES.sendTick]: { group: 'scheduler', concurrency: 1, attempts: 1, ephemeral: true },
  // Retries are decided per SMTP error class inside the processor (see ARCHITECTURE.md);
  // non-retryable outcomes throw UnrecoverableError.
  [QUEUES.emailSend]: { group: 'sender', concurrency: 10, attempts: 3, backoffMs: 2 * MIN, ephemeral: true },

  [QUEUES.imapFanout]: { group: 'scheduler', concurrency: 1, attempts: 1, ephemeral: true },
  [QUEUES.imapPoll]: { group: 'inbound', concurrency: 10, attempts: 3, backoffMs: 1 * MIN, ephemeral: true },
  [QUEUES.inboundProcess]: {
    group: 'inbound',
    concurrency: 5,
    attempts: 4,
    backoffMs: 15 * SEC,
    limiter: { max: 60, duration: 1 * MIN },
  },
  [QUEUES.handoff]: { group: 'inbound', concurrency: 5, attempts: 8, backoffMs: 1 * MIN },

  [QUEUES.maintenance]: { group: 'scheduler', concurrency: 1, attempts: 3, backoffMs: 1 * MIN },
};

/** Recurring jobs, registered with Queue#upsertJobScheduler (BullMQ v6 has no `repeat` option). */
export const SCHEDULES: ReadonlyArray<{ id: string; queue: QueueName; name: string; everyMs: number }> = [
  { id: 'send-tick', queue: QUEUES.sendTick, name: 'tick', everyMs: 1 * MIN },
  { id: 'imap-fanout', queue: QUEUES.imapFanout, name: 'fanout', everyMs: 2 * MIN },
  { id: 'warmup-promotion', queue: QUEUES.maintenance, name: 'warmup-promotion', everyMs: 60 * MIN },
  { id: 'dns-recheck', queue: QUEUES.maintenance, name: 'dns-recheck', everyMs: 6 * 60 * MIN },
  { id: 'send-reconciler', queue: QUEUES.maintenance, name: 'send-reconciler', everyMs: 5 * MIN },
  { id: 'bounce-breaker', queue: QUEUES.maintenance, name: 'bounce-breaker', everyMs: 15 * MIN },
  { id: 'lead-pipeline-sweep', queue: QUEUES.maintenance, name: 'lead-pipeline-sweep', everyMs: 15 * MIN },
  { id: 'inbound-sweep', queue: QUEUES.maintenance, name: 'inbound-sweep', everyMs: 5 * MIN },
];
