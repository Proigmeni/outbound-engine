import { describe, expect, it, vi } from 'vitest';
import { LogNotifier, MockNotifier, createNotifier } from '../../src/adapters/notifier/index.js';
import type { Logger } from '../../src/lib/logger.js';

describe('notifiers', () => {
  it('mock records alerts', async () => {
    const n = new MockNotifier();
    await n.notify({ severity: 'critical', action: 'mailbox.paused', title: 'Mailbox paused' });
    expect(n.alerts).toHaveLength(1);
    n.clear();
    expect(n.alerts).toHaveLength(0);
  });

  it('log notifier maps severity to log level', async () => {
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const n = new LogNotifier(log as unknown as Logger);
    await n.notify({ severity: 'critical', action: 'a.b', title: 'x' });
    await n.notify({ severity: 'warning', action: 'a.b', title: 'x' });
    await n.notify({ severity: 'info', action: 'a.b', title: 'x' });
    expect([log.error, log.warn, log.info].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it('factory builds both kinds', () => {
    expect(createNotifier('mock')).toBeInstanceOf(MockNotifier);
    expect(createNotifier('log')).toBeInstanceOf(LogNotifier);
  });
});
