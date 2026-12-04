import type { InjectOptions } from 'fastify';
import { buildApp } from '../../src/api/app.js';
import { routes, tenantRoutes } from '../../src/api/routes/index.js';
import { testDb } from './db.js';
import { mockDeps, type MockDeps } from './deps.js';

export const TEST_API_KEY = 'integration-key-0123456789';

/** The real operator API (all registered routes) over the test database. */
export async function testApp(deps: MockDeps = mockDeps()) {
  const app = await buildApp({ operatorApiKey: TEST_API_KEY, prisma: testDb(), deps, routes, tenantRoutes });
  const call = (method: InjectOptions['method'], url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url,
      headers: { 'x-api-key': TEST_API_KEY, 'x-operator': 'tester', ...headers },
      ...(payload !== undefined ? { payload: payload as InjectOptions['payload'] } : {}),
    });
  return { app, call, deps };
}

export const validClientBody = (overrides: Record<string, unknown> = {}) => ({
  name: 'Acme Outbound',
  slug: `acme-${Math.random().toString(36).slice(2, 8)}`,
  offer: 'We help B2B SaaS teams book qualified meetings.',
  icpCriteria: { description: 'Heads of sales at 50–500 person B2B SaaS companies', includeTitleKeywords: ['sales'] },
  senderPersona: { name: 'Alex', role: 'Founder' },
  timezone: 'America/New_York',
  ...overrides,
});
