import { ManualInfraAdapter, type InfraProviderAdapter } from '../../src/adapters/infra-provider/index.js';
import { MockMailboxReader } from '../../src/adapters/imap/index.js';
import { MockDnsResolver } from '../../src/adapters/dns/index.js';
import { MockLlmClient } from '../../src/adapters/llm/index.js';
import { MockVerifier } from '../../src/adapters/verification/index.js';
import { MockWebFetcher, MockWebhookPoster } from '../../src/adapters/web/index.js';
import type { JobPayloads, JobQueue, QueueName } from '../../src/queues/index.js';
import { MockNotifier } from '../../src/adapters/notifier/index.js';
import { MockMailTransport } from '../../src/adapters/smtp/index.js';
import type { Deps } from '../../src/deps.js';
import { testSecretBox } from './factories.js';

export interface MockDeps extends Deps {
  transport: MockMailTransport;
  reader: MockMailboxReader;
  resolver: MockDnsResolver;
  notifier: MockNotifier;
  verifier: MockVerifier;
  llm: MockLlmClient;
  web: MockWebFetcher;
  webhooks: MockWebhookPoster;
  jobs: MockJobQueue;
  clock: { now: Date; advanceDays(days: number): void };
}

/** Records enqueued jobs instead of sending them to Redis. */
export class MockJobQueue implements JobQueue {
  readonly jobs: Array<{ queue: QueueName; name: string; data: unknown; jobId?: string }> = [];
  async enqueue<N extends QueueName>(queue: N, name: string, data: JobPayloads[N], opts?: { jobId?: string }): Promise<void> {
    this.jobs.push({ queue, name, data, ...(opts?.jobId ? { jobId: opts.jobId } : {}) });
  }
  /** Removes and returns the queued jobs for one queue. */
  take<N extends QueueName>(queue: N): Array<JobPayloads[N]> {
    const taken = this.jobs.filter((j) => j.queue === queue);
    this.jobs.splice(0, this.jobs.length, ...this.jobs.filter((j) => j.queue !== queue));
    return taken.map((j) => j.data as JobPayloads[N]);
  }
}

/** All-mock dependencies with a controllable clock. */
export function mockDeps(start = new Date('2026-03-02T15:00:00Z')): MockDeps {
  const clock = {
    now: start,
    advanceDays(days: number) {
      clock.now = new Date(clock.now.getTime() + days * 86_400_000);
    },
  };
  return {
    box: testSecretBox,
    transport: new MockMailTransport(),
    reader: new MockMailboxReader(),
    resolver: new MockDnsResolver(),
    notifier: new MockNotifier(),
    infraProviders: new Map<string, InfraProviderAdapter>([['manual', new ManualInfraAdapter()]]),
    verifier: new MockVerifier(),
    llm: new MockLlmClient(),
    web: new MockWebFetcher(),
    webhooks: new MockWebhookPoster(),
    jobs: new MockJobQueue(),
    now: () => clock.now,
    clock,
  };
}
