import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/api/app.js';
import type { Deps } from '../../src/deps.js';
import { tenantOf } from '../../src/api/context.js';
import { pageArgs, paginationQuery, toPage } from '../../src/api/pagination.js';
import { parse } from '../../src/api/validation.js';
import { logger } from '../../src/lib/logger.js';
import { testDb } from '../helpers/db.js';
import { makeClient, makeLead } from '../helpers/factories.js';

const KEY = 'integration-key-0123456789';
const headers = { 'x-api-key': KEY };

/** A throwaway tenant route that exercises scoping, validation and pagination. */
const leadRoutes: FastifyPluginAsync = async (app) => {
  app.get('/leads', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const { db } = tenantOf(req);
    return toPage(await db.lead.findMany(pageArgs(q)), q.limit);
  });
  app.post('/leads', async (req, reply) => {
    const body = parse(z.object({ email: z.email() }), req.body);
    const { db } = tenantOf(req);
    const email = body.email.toLowerCase();
    const lead = await db.lead.create({
      data: { email, emailDomain: email.split('@')[1]!, source: 'MANUAL' } as never,
    });
    return reply.code(201).send({ id: lead.id, clientId: lead.clientId, actor: req.actor });
  });
};

let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  app = await buildApp({ operatorApiKey: KEY, prisma: testDb(), deps: {} as Deps, logger, tenantRoutes: [leadRoutes] });
});
afterAll(async () => {
  await app.close();
});

describe('tenant routes', () => {
  it('only return the path client’s rows', async () => {
    const a = await makeClient(testDb());
    const b = await makeClient(testDb());
    await makeLead(testDb(), { clientId: a.id });
    const leadB = await makeLead(testDb(), { clientId: b.id });

    const res = await app.inject({ method: 'GET', url: `/clients/${b.id}/leads`, headers });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((l: { id: string }) => l.id)).toEqual([leadB.id]);
  });

  it('create under the path client and record the operator label', async () => {
    const b = await makeClient(testDb());
    const res = await app.inject({
      method: 'POST',
      url: `/clients/${b.id}/leads`,
      headers: { ...headers, 'x-operator': 'sam' },
      payload: { email: 'New@Prospect.example.net' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ clientId: b.id, actor: { type: 'OPERATOR', id: 'sam' } });
  });

  it('return 404 for an unknown client and 400 for a malformed id', async () => {
    const missing = await app.inject({ method: 'GET', url: '/clients/2f1c7a52-9a8e-4c1e-9d7a-1b2c3d4e5f60/leads', headers });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');

    const malformed = await app.inject({ method: 'GET', url: '/clients/not-a-uuid/leads', headers });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('VALIDATION');
  });

  it('map validation failures to 400 with field paths', async () => {
    const b = await makeClient(testDb());
    const res = await app.inject({ method: 'POST', url: `/clients/${b.id}/leads`, headers, payload: { email: 'nope' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.issues[0].path).toBe('body.email');
  });

  it('map a unique violation to 409', async () => {
    const b = await makeClient(testDb());
    const send = () => app.inject({ method: 'POST', url: `/clients/${b.id}/leads`, headers, payload: { email: 'dup@prospect.example.net' } });
    expect((await send()).statusCode).toBe(201);
    const dup = await send();
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('CONFLICT');
  });

  it('paginate with a stable cursor', async () => {
    const b = await makeClient(testDb());
    for (let i = 0; i < 5; i++) await makeLead(testDb(), { clientId: b.id });

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const qs: string = cursor ? `?limit=2&cursor=${cursor}` : '?limit=2';
      const res = await app.inject({ method: 'GET', url: `/clients/${b.id}/leads${qs}`, headers });
      const page = res.json() as { data: Array<{ id: string }>; nextCursor: string | null };
      seen.push(...page.data.map((l) => l.id));
      cursor = page.nextCursor;
    } while (cursor);

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });
});
