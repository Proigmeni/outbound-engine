import { ManualInfraAdapter, type InfraProviderAdapter } from '../../src/adapters/infra-provider/index.js';
import { MockMailboxReader } from '../../src/adapters/imap/index.js';
import { MockDnsResolver } from '../../src/adapters/dns/index.js';
import { MockNotifier } from '../../src/adapters/notifier/index.js';
import { MockMailTransport } from '../../src/adapters/smtp/index.js';
import type { Deps } from '../../src/deps.js';
import { testSecretBox } from './factories.js';

export interface MockDeps extends Deps {
  transport: MockMailTransport;
  reader: MockMailboxReader;
  resolver: MockDnsResolver;
  notifier: MockNotifier;
  clock: { now: Date; advanceDays(days: number): void };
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
    now: () => clock.now,
    clock,
  };
}
