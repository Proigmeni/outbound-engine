import { QUEUES, type QueueName } from './config.js';

/**
 * Typed job payloads. Every tenant-scoped payload carries clientId, and every
 * processor must scope its queries by it. Payloads hold ids only — never
 * credentials, email bodies, or lead PII.
 */
interface Tenant {
  clientId: string;
}

export interface JobPayloads {
  [QUEUES.infraProvision]: Tenant & { domainId: string };
  [QUEUES.dnsCheck]: Tenant & { domainId: string };
  [QUEUES.leadImport]: Tenant & { importBatchId: string; source: string; campaignId?: string };
  [QUEUES.leadVerify]: Tenant & { leadIds: string[] };
  [QUEUES.leadIcpScore]: Tenant & { leadId: string };
  [QUEUES.leadResearch]: Tenant & { leadId: string };
  [QUEUES.draftGenerate]: Tenant & { enrollmentId: string };
  [QUEUES.sendTick]: Record<string, never>;
  [QUEUES.emailSend]: Tenant & { enrollmentId: string; stepNumber: number; mailboxId: string };
  [QUEUES.imapFanout]: Record<string, never>;
  [QUEUES.imapPoll]: Tenant & { mailboxId: string };
  [QUEUES.inboundProcess]: Tenant & { inboundMessageId: string };
  [QUEUES.handoff]: Tenant & { inboundMessageId: string };
  [QUEUES.maintenance]: Record<string, never>;
}

/**
 * Deterministic job ids. BullMQ rejects ids containing ":" and ids that are all
 * digits, so use "_" as the separator. These only prevent duplicate enqueues;
 * the real idempotency guarantee for sends is the SentEmail unique constraint.
 */
export const jobIds = {
  emailSend: (enrollmentId: string, stepNumber: number) => `send_${enrollmentId}_${stepNumber}`,
  imapPoll: (mailboxId: string) => `imap_${mailboxId}`,
  dnsCheck: (domainId: string) => `dns_${domainId}`,
  inboundProcess: (inboundMessageId: string) => `inbound_${inboundMessageId}`,
  handoff: (inboundMessageId: string) => `handoff_${inboundMessageId}`,
};

/**
 * The seam between orchestration code (API routes, processors, src/pipeline) and
 * BullMQ, so it can be faked in tests. Modules never enqueue: they return what
 * happened and the caller decides what runs next.
 */
export interface JobQueue {
  enqueue<N extends QueueName>(queue: N, name: string, data: JobPayloads[N], opts?: { jobId?: string }): Promise<void>;
}
