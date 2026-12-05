import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testDb } from '../helpers/db.js';
import { testApp, validClientBody } from '../helpers/app.js';

let api: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  api = await testApp();
});
afterAll(async () => {
  await api.app.close();
});

async function create(overrides: Record<string, unknown> = {}) {
  const res = await api.call('POST', '/clients', validClientBody(overrides));
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

describe('client creation', () => {
  it('creates an ONBOARDING client with defaults and an audit row', async () => {
    const { client } = await create();
    expect(client).toMatchObject({ status: 'ONBOARDING', requireDraftApproval: true, hasWebhookSecret: false });
    expect(client).not.toHaveProperty('webhookSecretEnc');
    expect(client.icpCriteria).toMatchObject({ excludeTitleKeywords: [], minScore: 0.6 });

    const audit = await testDb().auditLog.findMany({ where: { clientId: client.id } });
    expect(audit).toMatchObject([{ action: 'client.created', actorType: 'OPERATOR', actorId: 'tester' }]);
  });

  it('stores the exclusion list as CLIENT_EXCLUSION suppressions in the same transaction', async () => {
    const { client, exclusions } = await create({
      exclusionList: { emails: ['CEO@Customer.com', 'not-an-email@'], domains: ['competitor.io', 'https://www.rival.co.uk/x', 'gmail.com'] },
    });
    expect(exclusions.added).toBe(3);
    expect(exclusions.invalid.map((i: { value: string }) => i.value)).toEqual(['not-an-email@', 'gmail.com']);

    const rows = await testDb().suppressionEntry.findMany({ where: { clientId: client.id } });
    expect(rows.map((r) => [r.type, r.value, r.reason]).sort()).toEqual([
      ['DOMAIN', 'competitor.io', 'CLIENT_EXCLUSION'],
      ['DOMAIN', 'rival.co.uk', 'CLIENT_EXCLUSION'],
      ['EMAIL', 'ceo@customer.com', 'CLIENT_EXCLUSION'],
    ]);
  });

  it('rejects a duplicate slug with 409 and bad input with 400', async () => {
    await create({ slug: 'taken-slug' });
    expect((await api.call('POST', '/clients', validClientBody({ slug: 'taken-slug' }))).statusCode).toBe(409);

    const bad = await api.call('POST', '/clients', validClientBody({ timezone: 'Mars/Olympus', forwardingWebhookUrl: 'http://insecure.example.com' }));
    expect(bad.statusCode).toBe(400);
    const paths = bad.json().error.details.issues.map((i: { path: string }) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['body.timezone', 'body.forwardingWebhookUrl']));
  });
});

describe('client listing and editing', () => {
  it('lists clients with a status filter and pagination', async () => {
    const a = (await create()).client;
    await create();
    await create();
    await testDb().client.update({ where: { id: a.id }, data: { status: 'ACTIVE' } });

    const active = await api.call('GET', '/clients?status=ACTIVE');
    expect(active.json().data.map((c: { id: string }) => c.id)).toEqual([a.id]);

    const page = await api.call('GET', '/clients?limit=2');
    expect(page.json().data).toHaveLength(2);
    expect(page.json().nextCursor).not.toBeNull();
  });

  it('gets and updates one client, auditing only changed fields', async () => {
    const { client } = await create();
    const res = await api.call('PATCH', `/clients/${client.id}`, { name: 'Renamed', offer: client.offer, forwardingEmail: 'sales@acme.com' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Renamed', forwardingEmail: 'sales@acme.com' });
    expect((await api.call('GET', `/clients/${client.id}`)).json().name).toBe('Renamed');

    const audit = await testDb().auditLog.findFirstOrThrow({ where: { action: 'client.updated' } });
    expect(audit.before).toEqual({ name: 'Acme Outbound', forwardingEmail: null });
    expect(audit.after).toEqual({ name: 'Renamed', forwardingEmail: 'sales@acme.com' });
  });

  it('rejects an empty update', async () => {
    const { client } = await create();
    expect((await api.call('PATCH', `/clients/${client.id}`, {})).statusCode).toBe(400);
  });

  it('leaves omitted fields untouched (no defaults applied on update)', async () => {
    const { client } = await create({ timezone: 'Asia/Tokyo', requireDraftApproval: false });
    const res = await api.call('PATCH', `/clients/${client.id}`, { name: 'Only the name' });
    expect(res.json()).toMatchObject({ name: 'Only the name', timezone: 'Asia/Tokyo', requireDraftApproval: false });
  });
});

describe('client lifecycle', () => {
  it('requires a forwarding destination to activate', async () => {
    const { client } = await create();
    const blocked = await api.call('POST', `/clients/${client.id}/status`, { status: 'ACTIVE' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('PRECONDITION_FAILED');

    await api.call('PATCH', `/clients/${client.id}`, { forwardingWebhookUrl: 'https://crm.acme.com/hook' });
    await api.call('POST', `/clients/${client.id}/webhook-secret`);
    const ok = await api.call('POST', `/clients/${client.id}/status`, { status: 'ACTIVE', reason: 'kickoff done' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('ACTIVE');
  });

  it('refuses illegal transitions and edits after churn', async () => {
    const { client } = await create({ forwardingEmail: 'sales@acme.com' });
    expect((await api.call('POST', `/clients/${client.id}/status`, { status: 'PAUSED' })).statusCode).toBe(409);
    expect((await api.call('POST', `/clients/${client.id}/status`, { status: 'CHURNED' })).statusCode).toBe(200);
    expect((await api.call('POST', `/clients/${client.id}/status`, { status: 'ACTIVE' })).statusCode).toBe(409);
    expect((await api.call('PATCH', `/clients/${client.id}`, { name: 'x' })).statusCode).toBe(409);
  });
});
