import { expect, it } from 'vitest';
import { testDb } from '../helpers/db.js';
import { makeClient } from '../helpers/factories.js';

/**
 * Regression: @prisma/adapter-pg assumes a UTC session when parsing timestamptz.
 * Database-generated times must agree with the application clock whatever the
 * server's TimeZone setting (the dev/test cluster here runs in local time).
 */
it('reads database-generated timestamps without a time-zone shift', async () => {
  const before = Date.now();
  const client = await makeClient(testDb());
  const [row] = await testDb().$queryRaw<Array<{ now: Date; tz: string }>>`SELECT now() AS now, current_setting('TimeZone') AS tz`;
  const after = Date.now();

  expect(row!.tz).toBe('UTC');
  expect(Math.abs(row!.now.getTime() - after)).toBeLessThan(5_000);
  expect(client.createdAt.getTime()).toBeGreaterThanOrEqual(before - 5_000);
  expect(client.createdAt.getTime()).toBeLessThanOrEqual(after + 5_000);
});
