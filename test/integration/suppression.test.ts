import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findSuppressed, isSuppressed } from '../../src/modules/suppression/index.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeClient } from '../helpers/factories.js';
import { testApp } from '../helpers/app.js';

let api: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  api = await testApp();
});
afterAll(async () => {
  await api.app.close();
});

const tenant = (clientId: string) => ({ db: scoped(clientId), clientId });

describe('suppression is per client (M2 acceptance)', () => {
  it('suppresses an address for one client and not another', async () => {
    const a = await makeClient(testDb());
    const b = await makeClient(testDb());
    const res = await api.call('POST', `/clients/${a.id}/suppressions`, { value: 'Jane@Prospect.com', reason: 'UNSUBSCRIBE' });
    expect(res.statusCode, res.body).toBe(201);

    expect(await isSuppressed(tenant(a.id), 'jane@prospect.com')).toMatchObject({ suppressed: true, entry: { reason: 'UNSUBSCRIBE' } });
    expect(await isSuppressed(tenant(b.id), 'jane@prospect.com')).toEqual({ suppressed: false });

    const checkB = await api.call('GET', `/clients/${b.id}/suppressions/check?email=jane@prospect.com`);
    expect(checkB.json()).toEqual({ suppressed: false });
    expect((await api.call('GET', `/clients/${b.id}/suppressions`)).json().data).toEqual([]);
  });

  it('lets two clients hold the same entry independently', async () => {
    const a = await makeClient(testDb());
    const b = await makeClient(testDb());
    for (const c of [a, b]) {
      expect((await api.call('POST', `/clients/${c.id}/suppressions`, { value: 'competitor.io' })).statusCode).toBe(201);
    }
    const entryA = (await api.call('GET', `/clients/${a.id}/suppressions`)).json().data[0];
    expect((await api.call('DELETE', `/clients/${b.id}/suppressions/${entryA.id}`)).statusCode).toBe(404);
    expect((await api.call('DELETE', `/clients/${a.id}/suppressions/${entryA.id}`)).statusCode).toBe(204);
    expect(await isSuppressed(tenant(a.id), 'x@competitor.io')).toEqual({ suppressed: false });
    expect((await isSuppressed(tenant(b.id), 'x@competitor.io')).suppressed).toBe(true);
  });
});

describe('suppression matching', () => {
  it('matches domain entries against any subdomain address, preferring the address entry', async () => {
    const c = await makeClient(testDb());
    await api.call('POST', `/clients/${c.id}/suppressions/bulk`, { values: ['acme.co.uk', 'boss@eu.acme.co.uk'] });

    expect(await isSuppressed(tenant(c.id), 'someone@sales.acme.co.uk')).toMatchObject({ suppressed: true, entry: { type: 'DOMAIN' } });
    expect(await isSuppressed(tenant(c.id), 'BOSS@eu.acme.co.uk')).toMatchObject({ suppressed: true, entry: { type: 'EMAIL' } });
    expect(await isSuppressed(tenant(c.id), 'someone@acme.com')).toEqual({ suppressed: false });
    expect(await isSuppressed(tenant(c.id), 'garbage')).toEqual({ suppressed: false });
  });

  it('checks a batch in one query', async () => {
    const c = await makeClient(testDb());
    await api.call('POST', `/clients/${c.id}/suppressions/bulk`, { values: ['blocked.com', 'one@ok.com'] });
    const hit = await findSuppressed(tenant(c.id), ['A@blocked.com', 'b@sub.blocked.com', 'one@ok.com', 'two@ok.com', 'bad']);
    expect([...hit].sort()).toEqual(['a@blocked.com', 'b@sub.blocked.com', 'one@ok.com']);
  });
});

describe('suppression API', () => {
  it('bulk-adds with normalisation, duplicate skipping and invalid reporting, auditing once', async () => {
    const c = await makeClient(testDb());
    await api.call('POST', `/clients/${c.id}/suppressions`, { value: 'old@acme.com' });

    const res = await api.call('POST', `/clients/${c.id}/suppressions/bulk`, {
      values: ['old@acme.com', 'New@Acme.com', 'new@acme.com', 'rival.io', 'gmail.com', 'nope@'],
      reason: 'CLIENT_EXCLUSION',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ added: 2, skipped: 2 });
    expect(res.json().invalid.map((i: { value: string }) => i.value)).toEqual(['gmail.com', 'nope@']);

    const audits = await testDb().auditLog.findMany({ where: { clientId: c.id, action: 'suppression.added' } });
    expect(audits).toHaveLength(2);
  });

  it('returns 200 for an existing entry and 400 for an invalid single value', async () => {
    const c = await makeClient(testDb());
    expect((await api.call('POST', `/clients/${c.id}/suppressions`, { value: 'x@acme.com' })).statusCode).toBe(201);
    expect((await api.call('POST', `/clients/${c.id}/suppressions`, { value: 'X@ACME.com' })).statusCode).toBe(200);
    const bad = await api.call('POST', `/clients/${c.id}/suppressions`, { value: 'hotmail.com' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.details.issues[0].message).toContain('consumer mail provider');
  });

  it('filters the list by type and prefix', async () => {
    const c = await makeClient(testDb());
    await api.call('POST', `/clients/${c.id}/suppressions/bulk`, { values: ['acme.com', 'ann@acme.com', 'bob@other.com'] });
    const domains = (await api.call('GET', `/clients/${c.id}/suppressions?type=DOMAIN`)).json().data;
    expect(domains.map((d: { value: string }) => d.value)).toEqual(['acme.com']);
    const prefixed = (await api.call('GET', `/clients/${c.id}/suppressions?q=ANN`)).json().data;
    expect(prefixed.map((d: { value: string }) => d.value)).toEqual(['ann@acme.com']);
  });
});
