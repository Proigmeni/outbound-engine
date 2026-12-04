import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SmtpSendError } from '../../src/adapters/smtp/index.js';
import { pauseMailbox, promoteWarmedMailboxes, recheckDomains } from '../../src/modules/infra/index.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeClient, testSecretBox } from '../helpers/factories.js';
import { testApp } from '../helpers/app.js';
import { mockDeps, type MockDeps } from '../helpers/deps.js';

let deps: MockDeps;
let api: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  deps = mockDeps();
  api = await testApp(deps);
});
afterAll(async () => {
  await api.app.close();
});
beforeEach(() => {
  deps.clock.now = new Date('2026-03-02T15:00:00Z');
  deps.notifier.clear();
  deps.transport.accountFailures.clear();
  deps.reader.authFailures.clear();
  deps.resolver.txt.clear();
  deps.resolver.mx.clear();
  deps.resolver.redirects.clear();
});

const APP_PASSWORD = 'abcd efgh ijkl mnop';

async function domain(clientId: string, ownershipType: 'MANAGED' | 'BYO', name = `try${Math.random().toString(36).slice(2, 8)}.com`) {
  const res = await api.call('POST', `/clients/${clientId}/domains`, { name, ownershipType, redirectUrl: 'https://acme.com' });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { domain: { id: string; name: string; status: string }; requiredRecords: Array<{ type: string; host: string }> };
}

async function activeDomain(clientId: string, ownershipType: 'MANAGED' | 'BYO') {
  const { domain: d } = await domain(clientId, ownershipType);
  deps.resolver.configureGoogle(d.name);
  const res = await api.call('POST', `/clients/${clientId}/domains/${d.id}/status`, { status: 'ACTIVE' });
  expect(res.statusCode, res.body).toBe(200);
  return d;
}

async function mailbox(clientId: string, domainId: string, localPart = 'alex') {
  const res = await api.call('POST', `/clients/${clientId}/domains/${domainId}/mailboxes`, {
    localPart,
    displayName: 'Alex Rivera',
    smtpPassword: APP_PASSWORD,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string; email: string; status: string; warmupEndsAt: string | null };
}

describe('domains', () => {
  it('registers a domain as PENDING and returns the records to set', async () => {
    const c = await makeClient(testDb());
    const { domain: d, requiredRecords } = await domain(c.id, 'MANAGED', 'TryAcme.com');
    expect(d).toMatchObject({ name: 'tryacme.com', status: 'PENDING', infraProvider: 'manual', dkimSelector: 'google' });
    expect(requiredRecords.map((r) => `${r.type} ${r.host}`)).toEqual([
      'TXT tryacme.com',
      'TXT google._domainkey.tryacme.com',
      'TXT _dmarc.tryacme.com',
      'MX tryacme.com',
    ]);
  });

  it('never lets two clients hold the same domain, and validates input', async () => {
    const a = await makeClient(testDb());
    const b = await makeClient(testDb());
    await domain(a.id, 'BYO', 'shared.com');
    expect((await api.call('POST', `/clients/${b.id}/domains`, { name: 'shared.com', ownershipType: 'BYO' })).statusCode).toBe(409);
    expect((await api.call('POST', `/clients/${a.id}/domains`, { name: 'not a domain', ownershipType: 'BYO' })).statusCode).toBe(400);
    expect((await api.call('POST', `/clients/${a.id}/domains`, { name: 'x.com', ownershipType: 'MANAGED', infraProvider: 'nope' })).statusCode).toBe(400);
  });

  it('blocks activation until DNS passes, returning the missing records', async () => {
    const c = await makeClient(testDb());
    const { domain: d } = await domain(c.id, 'BYO');

    const blocked = await api.call('POST', `/clients/${c.id}/domains/${d.id}/status`, { status: 'ACTIVE' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.details.missing).toHaveLength(4);
    const stored = await testDb().domain.findUniqueOrThrow({ where: { id: d.id } });
    expect(stored).toMatchObject({ status: 'PENDING', spfOk: false, mxOk: false });
    expect(stored.dnsCheckedAt).not.toBeNull();

    deps.resolver.configureGoogle(d.name, { redirectTo: 'https://acme.com/' });
    const check = await api.call('POST', `/clients/${c.id}/domains/${d.id}/dns-check`);
    expect(check.json()).toMatchObject({ ok: true, checks: { redirect: { ok: true } } });
    expect((await api.call('POST', `/clients/${c.id}/domains/${d.id}/status`, { status: 'ACTIVE' })).json().domain.status).toBe('ACTIVE');
  });
});

describe('mailboxes', () => {
  it('verifies logins, seals credentials and never returns them', async () => {
    const c = await makeClient(testDb());
    const { domain: d } = await domain(c.id, 'BYO');
    const m = await mailbox(c.id, d.id);
    expect(m).toMatchObject({ email: `alex@${d.name}`, status: 'PENDING', smtpHost: 'smtp.gmail.com', smtpPort: 465, imapHost: 'imap.gmail.com' });
    expect(JSON.stringify(m)).not.toMatch(/cred|abcd/);

    const row = await testDb().mailbox.findUniqueOrThrow({ where: { id: m.id } });
    const creds = testSecretBox.open({ ciphertext: row.credCiphertext, iv: row.credIv, authTag: row.credAuthTag, keyVersion: row.credKeyVersion });
    expect(creds).toEqual({ smtpPassword: 'abcdefghijklmnop', imapPassword: 'abcdefghijklmnop' });

    const audit = JSON.stringify(await testDb().auditLog.findMany());
    expect(audit).not.toContain('abcdefghijklmnop');
    expect(audit).not.toContain(row.credCiphertext);

    const listed = await api.call('GET', `/clients/${c.id}/mailboxes`);
    expect(JSON.stringify(listed.json())).not.toContain('cred');
  });

  it('reports which login failed and stores nothing', async () => {
    const c = await makeClient(testDb());
    const { domain: d } = await domain(c.id, 'BYO');
    deps.transport.failAuth(`bob@${d.name}`);
    const res = await api.call('POST', `/clients/${c.id}/domains/${d.id}/mailboxes`, { localPart: 'bob', displayName: 'Bob', smtpPassword: 'wrong' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.issues).toEqual([{ path: 'smtp', message: expect.stringContaining('login rejected') }]);
    expect(await testDb().mailbox.count()).toBe(0);
  });

  it('refuses Microsoft 365 mailboxes with an explanation', async () => {
    const c = await makeClient(testDb());
    const { domain: d } = await domain(c.id, 'BYO');
    const res = await api.call('POST', `/clients/${c.id}/domains/${d.id}/mailboxes`, {
      localPart: 'x',
      displayName: 'X',
      provider: 'MICROSOFT_365',
      smtpPassword: 'p',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain('OAuth');

    const other = await api.call('POST', `/clients/${c.id}/domains/${d.id}/mailboxes`, {
      localPart: 'y',
      displayName: 'Y',
      provider: 'OTHER',
      smtpHost: 'smtp.zoho.com',
      imapHost: 'imap.zoho.com',
      smtpPassword: 'p',
    });
    expect(other.statusCode).toBe(409);
  });

  it('isolates mailboxes and domains between clients', async () => {
    const a = await makeClient(testDb());
    const b = await makeClient(testDb());
    const { domain: d } = await domain(a.id, 'BYO');
    const m = await mailbox(a.id, d.id);
    expect((await api.call('GET', `/clients/${b.id}/domains/${d.id}`)).statusCode).toBe(404);
    expect((await api.call('GET', `/clients/${b.id}/mailboxes/${m.id}`)).statusCode).toBe(404);
    const hijack = await api.call('POST', `/clients/${b.id}/domains/${d.id}/mailboxes`, { localPart: 'evil', displayName: 'E', smtpPassword: 'p' });
    expect(hijack.statusCode).toBe(404);
  });
});

describe('mailbox lifecycle (M3 acceptance)', () => {
  it('cannot leave PENDING while its domain fails DNS', async () => {
    const c = await makeClient(testDb());
    const { domain: d } = await domain(c.id, 'BYO');
    const m = await mailbox(c.id, d.id);
    const res = await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.domainStatus).toBe('PENDING');
  });

  it('sends a BYO mailbox straight to ACTIVE', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'BYO');
    const m = await mailbox(c.id, d.id);
    expect((await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' })).json().status).toBe('ACTIVE');
  });

  it('holds a MANAGED mailbox in WARMING for 14 days, then the job promotes it', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'MANAGED');
    const m = await mailbox(c.id, d.id);

    const warming = (await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' })).json();
    expect(warming.status).toBe('WARMING');
    expect(warming.warmupEndsAt).toBe('2026-03-16T15:00:00.000Z');

    deps.clock.advanceDays(13);
    const early = await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' });
    expect(early.statusCode).toBe(409);
    expect(await promoteWarmedMailboxes(testDb(), deps)).toBe(0);

    deps.clock.advanceDays(1);
    expect(await promoteWarmedMailboxes(testDb(), deps)).toBe(1);
    expect((await testDb().mailbox.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('ACTIVE');
    expect(await testDb().auditLog.count({ where: { action: 'mailbox.warmup_completed', actorType: 'SYSTEM' } })).toBe(1);
  });

  it('resumes a paused mailbox where it left off', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'MANAGED');
    const m = await mailbox(c.id, d.id);
    const go = (status: string) => api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status, reason: 'test' });

    await go('ACTIVE');
    expect((await go('PAUSED')).json()).toMatchObject({ status: 'PAUSED', pauseReason: 'MANUAL' });
    expect((await go('ACTIVE')).json()).toMatchObject({ status: 'WARMING', pauseReason: null });
    deps.clock.advanceDays(15);
    await go('PAUSED');
    expect((await go('ACTIVE')).json().status).toBe('ACTIVE');
  });

  it('re-verifies logins before resuming from an auth failure, and rotation fixes it', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'BYO');
    const m = await mailbox(c.id, d.id);
    await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' });
    await pauseMailbox({ db: scoped(c.id), clientId: c.id }, m.id, 'AUTH_FAILURE', { type: 'SYSTEM', id: 'sender' }, '535 rejected', deps.now());

    deps.reader.authFailures.add(m.email);
    const blocked = await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' });
    expect(blocked.statusCode).toBe(400);

    deps.reader.authFailures.clear();
    const rotated = await api.call('PUT', `/clients/${c.id}/mailboxes/${m.id}/credentials`, { smtpPassword: 'new pass word abcd' });
    expect(rotated.json()).toMatchObject({ status: 'PAUSED', authFailures: 0 });
    expect((await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' })).json().status).toBe('ACTIVE');
    expect(await testDb().auditLog.count({ where: { action: 'mailbox.credentials_rotated' } })).toBe(1);
  });

  it('updates quota and display name without touching other fields', async () => {
    const c = await makeClient(testDb());
    const { domain: d } = await domain(c.id, 'BYO');
    const m = await mailbox(c.id, d.id);
    const res = await api.call('PATCH', `/clients/${c.id}/mailboxes/${m.id}`, { dailyQuota: 40 });
    expect(res.json()).toMatchObject({ dailyQuota: 40, displayName: 'Alex Rivera' });
  });

  it('retiring a domain retires its mailboxes', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'BYO');
    await mailbox(c.id, d.id, 'one');
    await mailbox(c.id, d.id, 'two');
    await api.call('POST', `/clients/${c.id}/domains/${d.id}/status`, { status: 'RETIRED' });
    expect(await testDb().mailbox.count({ where: { domainId: d.id, status: 'RETIRED' } })).toBe(2);
    expect((await api.call('POST', `/clients/${c.id}/domains/${d.id}/status`, { status: 'ACTIVE' })).statusCode).toBe(409);
  });
});

describe('scheduled DNS re-checks', () => {
  it('pauses a domain whose records broke, alerts, and resumes it once fixed', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'BYO');

    deps.resolver.txt.delete(`_dmarc.${d.name}`);
    expect(await recheckDomains(testDb(), deps)).toEqual({ checked: 1, paused: 1, resumed: 0 });
    expect(await testDb().domain.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ status: 'PAUSED', pauseReason: 'DNS_FAILURE' });
    expect(deps.notifier.alerts).toMatchObject([{ severity: 'critical', action: 'domain.paused', clientId: c.id }]);

    deps.resolver.configureGoogle(d.name);
    expect(await recheckDomains(testDb(), deps)).toEqual({ checked: 1, paused: 0, resumed: 1 });
    expect((await testDb().domain.findUniqueOrThrow({ where: { id: d.id } })).status).toBe('ACTIVE');
  });

  it('leaves domains alone when lookups fail, and never resumes a manually paused one', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'BYO');
    const realTxt = deps.resolver.resolveTxt.bind(deps.resolver);
    deps.resolver.resolveTxt = async () => {
      throw new Error('ESERVFAIL');
    };
    try {
      expect((await recheckDomains(testDb(), deps)).paused).toBe(0);
    } finally {
      deps.resolver.resolveTxt = realTxt;
    }

    await api.call('POST', `/clients/${c.id}/domains/${d.id}/status`, { status: 'PAUSED' });
    expect((await recheckDomains(testDb(), deps)).checked).toBe(0);
    expect((await testDb().domain.findUniqueOrThrow({ where: { id: d.id } })).status).toBe('PAUSED');
  });
});

describe('send-path classification feeding pauses', () => {
  it('pauseMailbox is a no-op on an already paused mailbox', async () => {
    const c = await makeClient(testDb());
    const d = await activeDomain(c.id, 'BYO');
    const m = await mailbox(c.id, d.id);
    await api.call('POST', `/clients/${c.id}/mailboxes/${m.id}/status`, { status: 'ACTIVE' });
    const t = { db: scoped(c.id), clientId: c.id };
    const actor = { type: 'SYSTEM' as const, id: 'breaker' };
    expect(await pauseMailbox(t, m.id, 'BOUNCE_RATE', actor, '5%', deps.now())).toBe(true);
    expect(await pauseMailbox(t, m.id, 'BOUNCE_RATE', actor, '5%', deps.now())).toBe(false);
    expect(new SmtpSendError('AUTH', 'x').kind).toBe('AUTH');
  });
});
