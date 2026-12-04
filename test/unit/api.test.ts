import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/api/app.js';
import type { Deps } from '../../src/deps.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { NotFoundError } from '../../src/lib/errors.js';

const KEY = 'test-key-0123456789';

async function app() {
  return buildApp({
    operatorApiKey: KEY,
    prisma: {} as PrismaClient,
    deps: {} as Deps,
    routes: [
      async (r) => {
        r.get('/boom', async () => {
          throw new Error('connection to db-host-1 failed with password hunter2');
        });
        r.get('/missing', async () => {
          throw new NotFoundError('Widget');
        });
        r.post('/echo', async (req) => req.body);
      },
    ],
  });
}

describe('operator API', () => {
  it('serves /health without a key', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('rejects other routes without the operator key, or with a wrong one', async () => {
    const a = await app();
    expect((await a.inject({ method: 'GET', url: '/missing' })).statusCode).toBe(401);
    expect((await a.inject({ method: 'GET', url: '/missing', headers: { 'x-api-key': 'wrong' } })).statusCode).toBe(401);
  });

  it('never sends the message of an unexpected error', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/boom', headers: { 'x-api-key': KEY } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'INTERNAL', message: 'Internal server error' } });
    expect(res.body).not.toContain('hunter2');
  });

  it('maps AppErrors and unknown routes to JSON errors', async () => {
    const a = await app();
    const missing = await a.inject({ method: 'GET', url: '/missing', headers: { 'x-api-key': KEY } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toEqual({ code: 'NOT_FOUND', message: 'Widget not found' });

    const noRoute = await a.inject({ method: 'GET', url: '/nope', headers: { 'x-api-key': KEY } });
    expect(noRoute.statusCode).toBe(404);
  });

  it('treats an empty JSON body as no body, and still rejects prototype poisoning', async () => {
    const a = await app();
    const empty = await a.inject({ method: 'POST', url: '/echo', headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, payload: '' });
    expect(empty.statusCode).toBe(200);
    const poisoned = await a.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      payload: '{"__proto__":{"admin":true}}',
    });
    expect(poisoned.statusCode).toBe(400);
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await (await app()).inject({
      method: 'POST',
      url: '/echo',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      payload: '{bad json',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BAD_REQUEST');
  });
});
