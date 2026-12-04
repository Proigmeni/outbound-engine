import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/api/app.js';

describe('operator API', () => {
  const app = buildApp({ operatorApiKey: 'test-key-0123456789' });

  it('serves /health without a key', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('rejects other routes without the operator key', async () => {
    const res = await app.inject({ method: 'GET', url: '/clients' });
    expect(res.statusCode).toBe(401);
  });
});
