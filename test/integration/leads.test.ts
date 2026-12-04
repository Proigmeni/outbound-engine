import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { scoreLead, verifyLeads } from '../../src/modules/leads/index.js';
import { sweepLeadPipeline } from '../../src/pipeline/leads.system.js';
import { QUEUES } from '../../src/queues/index.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeClient, makeLead } from '../helpers/factories.js';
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
  deps.jobs.jobs.length = 0;
  deps.verifier.verdicts.clear();
  deps.verifier.calls.length = 0;
  deps.llm.calls.length = 0;
  deps.resolver.mx.clear();
  deps.resolver.mxFallback = [{ exchange: 'mx.prospect.example', priority: 10 }];
  deps.llm.on('icp-score', () => ({ score: 0.9, reason: 'Sales leader at a SaaS company' }));
});

const tenant = (clientId: string) => ({ db: scoped(clientId), clientId });

const CSV = [
  'Email,First Name,Title,Company,Website,Industry',
  'jane@acme.com,Jane,VP Sales,Acme,acme.com,Software',
  'JANE@acme.com,Jane,VP Sales,Acme,acme.com,Software',
  'bob@beta.io,Bob,Head of Revenue,Beta,beta.io,SaaS',
  'carol@competitor.com,Carol,CRO,Competitor,competitor.com,SaaS',
  'dan@gmail.com,Dan,Sales Director,Customer Inc,customer.com,Software',
  'not-an-email,Eve,CEO,Eve Co,eve.co,SaaS',
  'frank@gamma.dev,Frank,Sales Intern,Gamma,gamma.dev,Software',
].join('\n');

async function client() {
  return makeClient(testDb(), {
    icpCriteria: {
      description: 'Sales leaders at B2B software companies',
      includeTitleKeywords: ['sales', 'revenue', 'cro'],
      excludeTitleKeywords: ['intern'],
      industries: [],
      excludeIndustries: [],
      minScore: 0.6,
    },
  });
}

async function importCsv(clientId: string, csv = CSV) {
  const res = await api.call('POST', `/clients/${clientId}/leads/import`, csv, { 'content-type': 'text/csv' });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

/** Runs queued verify and score jobs the way the workers would. */
async function drainPipeline() {
  for (let guard = 0; guard < 10 && deps.jobs.jobs.length > 0; guard++) {
    for (const job of deps.jobs.take(QUEUES.leadVerify)) {
      const out = await verifyLeads(tenant(job.clientId), deps, job.leadIds);
      for (const leadId of out.verified) await deps.jobs.enqueue(QUEUES.leadIcpScore, 'score', { clientId: job.clientId, leadId });
    }
    for (const job of deps.jobs.take(QUEUES.leadIcpScore)) await scoreLead(tenant(job.clientId), deps, job.leadId);
  }
}

describe('lead import', () => {
  it('normalises, de-duplicates, applies suppression (including company domain) and queues verification', async () => {
    const c = await client();
    await api.call('POST', `/clients/${c.id}/suppressions/bulk`, { values: ['competitor.com', 'customer.com'], reason: 'CLIENT_EXCLUSION' });

    const result = await importCsv(c.id);
    expect(result).toMatchObject({ received: 7, inserted: 3, duplicates: 1, suppressed: 2, invalid: 1 });
    expect(result.errors).toEqual([{ row: 6, email: 'not-an-email', reason: 'invalid email address' }]);
    expect(result).not.toHaveProperty('insertedIds');

    const leads = await testDb().lead.findMany({ where: { clientId: c.id }, orderBy: { email: 'asc' } });
    expect(leads.map((l) => [l.email, l.status, l.companyDomain])).toEqual([
      ['bob@beta.io', 'NEW', 'beta.io'],
      ['frank@gamma.dev', 'NEW', 'gamma.dev'],
      ['jane@acme.com', 'NEW', 'acme.com'],
    ]);
    expect(leads.every((l) => l.importBatchId === result.importBatchId && l.source === 'CSV')).toBe(true);

    const verifyJobs = deps.jobs.take(QUEUES.leadVerify);
    expect(verifyJobs).toHaveLength(1);
    expect(verifyJobs[0]!.leadIds.sort()).toEqual(leads.map((l) => l.id).sort());
  });

  it('re-importing the same file creates no duplicates (M4 acceptance)', async () => {
    const c = await client();
    const first = await importCsv(c.id);
    deps.jobs.jobs.length = 0;
    const second = await importCsv(c.id);
    expect(second).toMatchObject({ inserted: 0, duplicates: first.inserted + 1 });
    expect(await testDb().lead.count({ where: { clientId: c.id } })).toBe(first.inserted);
    expect(deps.jobs.take(QUEUES.leadVerify)).toEqual([]);
  });

  it('dedupes per client: the same person can be a lead for two clients', async () => {
    const a = await client();
    const b = await client();
    await importCsv(a.id);
    expect((await importCsv(b.id)).inserted).toBe(5);
  });

  it('refuses imports for a churned client', async () => {
    const c = await makeClient(testDb(), { status: 'CHURNED' });
    const res = await api.call('POST', `/clients/${c.id}/leads/import`, 'email\na@b.com\n', { 'content-type': 'text/csv' });
    expect(res.statusCode).toBe(409);
  });

  it('stores the leads and reports queued: false when the queue is down', async () => {
    const c = await client();
    const realEnqueue = deps.jobs.enqueue.bind(deps.jobs);
    deps.jobs.enqueue = async () => {
      throw new Error('redis down');
    };
    try {
      const res = await api.call('POST', `/clients/${c.id}/leads/import`, 'email\nq@acme.com\n', { 'content-type': 'text/csv' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ inserted: 1, queued: false });
    } finally {
      deps.jobs.enqueue = realEnqueue;
    }
  });

  it('handles a large CSV (over 1 MB, 20k rows) within the route body limit', async () => {
    const c = await client();
    const rows = Array.from({ length: 20_000 }, (_, i) => `person${i}@company${i % 500}.com,Person ${i},Head of Sales,Company ${i % 500},Software`);
    const csv = ['email,name,title,company,industry', ...rows].join('\n');
    expect(Buffer.byteLength(csv)).toBeGreaterThan(1024 * 1024);
    const started = Date.now();
    const res = await api.call('POST', `/clients/${c.id}/leads/import`, csv, { 'content-type': 'text/csv' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ received: 20_000, inserted: 20_000 });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(deps.jobs.take(QUEUES.leadVerify)).toHaveLength(400);
  }, 60_000);

  it('accepts JSON and rejects unusable bodies', async () => {
    const c = await client();
    const res = await api.call('POST', `/clients/${c.id}/leads/import`, { leads: [{ email: 'x@acme.com', title: 'CRO' }] });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ inserted: 1 });
    expect((await testDb().lead.findFirstOrThrow({ where: { clientId: c.id } })).source).toBe('MANUAL');

    const noEmail = await api.call('POST', `/clients/${c.id}/leads/import`, 'name\nJane\n', { 'content-type': 'text/csv' });
    expect(noEmail.statusCode).toBe(400);
    const empty = await api.call('POST', `/clients/${c.id}/leads/import`, '', { 'content-type': 'text/csv' });
    expect(empty.statusCode).toBe(400);
  });
});

describe('verification', () => {
  it('only VALID addresses become VERIFIED; the rest are dropped with their verdict', async () => {
    const c = await client();
    const leads = await Promise.all(
      ['ok@a.com', 'catch@b.com', 'risky@c.com', 'bad@d.com', 'unknown@e.com'].map((email) => makeLead(testDb(), { clientId: c.id, email, status: 'NEW' })),
    );
    deps.verifier.verdicts.set('catch@b.com', 'CATCH_ALL');
    deps.verifier.verdicts.set('risky@c.com', 'RISKY');
    deps.verifier.verdicts.set('bad@d.com', 'INVALID');
    deps.verifier.verdicts.set('unknown@e.com', 'UNKNOWN');

    const out = await verifyLeads(tenant(c.id), deps, leads.map((l) => l.id));
    expect(out).toMatchObject({ verified: [leads[0]!.id], invalid: 4, suppressed: 0, skipped: 0 });
    const rows = await testDb().lead.findMany({ where: { clientId: c.id }, orderBy: { email: 'asc' } });
    expect(rows.map((r) => [r.email, r.status, r.verificationStatus, r.statusReason])).toEqual([
      ['bad@d.com', 'INVALID', 'INVALID', 'verifier: INVALID'],
      ['catch@b.com', 'INVALID', 'CATCH_ALL', 'verifier: CATCH_ALL'],
      ['ok@a.com', 'VERIFIED', 'VALID', null],
      ['risky@c.com', 'INVALID', 'RISKY', 'verifier: RISKY'],
      ['unknown@e.com', 'INVALID', 'UNKNOWN', 'verifier: UNKNOWN'],
    ]);
  });

  it('drops domains without MX locally (no verifier spend) and defers to the verifier on lookup errors', async () => {
    const c = await client();
    const noMx = await makeLead(testDb(), { clientId: c.id, email: 'x@nomx.test', status: 'NEW' });
    const flaky = await makeLead(testDb(), { clientId: c.id, email: 'y@flaky.test', status: 'NEW' });
    deps.resolver.mx.set('nomx.test', []);
    deps.resolver.mxFallback = null;
    const realMx = deps.resolver.resolveMx.bind(deps.resolver);
    deps.resolver.resolveMx = async (h) => {
      if (h === 'flaky.test') throw new Error('ESERVFAIL');
      return realMx(h);
    };
    try {
      const out = await verifyLeads(tenant(c.id), deps, [noMx.id, flaky.id]);
      expect(out.verified).toEqual([flaky.id]);
      expect(deps.verifier.calls).toEqual([['y@flaky.test']]);
      expect(await testDb().lead.findUniqueOrThrow({ where: { id: noMx.id } })).toMatchObject({
        status: 'INVALID',
        verificationProvider: 'local',
        statusReason: 'no MX record for nomx.test',
      });
    } finally {
      deps.resolver.resolveMx = realMx;
    }
  });

  it('re-checks suppression added after import, and is idempotent', async () => {
    const c = await client();
    const lead = await makeLead(testDb(), { clientId: c.id, email: 'late@blocked.com', companyDomain: 'blocked.com', status: 'NEW' });
    await api.call('POST', `/clients/${c.id}/suppressions`, { value: 'blocked.com' });

    expect(await verifyLeads(tenant(c.id), deps, [lead.id])).toMatchObject({ suppressed: 1, verified: [] });
    expect((await testDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe('SUPPRESSED');
    expect(await verifyLeads(tenant(c.id), deps, [lead.id])).toMatchObject({ skipped: 1 });
    expect(deps.verifier.calls).toEqual([]);
  });

  it('saves answered verdicts and leaves unanswered leads NEW for the retry', async () => {
    const c = await client();
    const a = await makeLead(testDb(), { clientId: c.id, email: 'a@one.com', status: 'NEW' });
    const b = await makeLead(testDb(), { clientId: c.id, email: 'b@two.com', status: 'NEW' });
    deps.verifier.unanswered.add('b@two.com');
    const first = await verifyLeads(tenant(c.id), deps, [a.id, b.id]);
    expect(first).toMatchObject({ verified: [a.id], unanswered: [b.id] });
    expect((await testDb().lead.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('NEW');

    deps.verifier.unanswered.clear();
    deps.verifier.calls.length = 0;
    expect((await verifyLeads(tenant(c.id), deps, [a.id, b.id])).verified).toEqual([b.id]);
    expect(deps.verifier.calls).toEqual([['b@two.com']]);
  });

  it('leaves leads NEW when the verifier fails, so the job can retry', async () => {
    const c = await client();
    const lead = await makeLead(testDb(), { clientId: c.id, status: 'NEW' });
    deps.verifier.failNext = new Error('verifier down');
    await expect(verifyLeads(tenant(c.id), deps, [lead.id])).rejects.toThrow('verifier down');
    expect((await testDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe('NEW');
    expect((await verifyLeads(tenant(c.id), deps, [lead.id])).verified).toEqual([lead.id]);
  });
});

describe('ICP scoring', () => {
  it('disqualifies on rules without calling the LLM', async () => {
    const c = await client();
    const lead = await makeLead(testDb(), { clientId: c.id, title: 'Sales Intern', status: 'VERIFIED', verificationStatus: 'VALID' });
    expect(await scoreLead(tenant(c.id), deps, lead.id)).toMatchObject({ status: 'DISQUALIFIED', stage: 'rules' });
    expect(deps.llm.calls).toHaveLength(0);
    expect(await testDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ icpRulesPassed: false, icpScore: null });
  });

  it('qualifies at or above minScore and disqualifies below it', async () => {
    const c = await client();
    const good = await makeLead(testDb(), { clientId: c.id, title: 'VP Sales', status: 'VERIFIED', verificationStatus: 'VALID' });
    const weak = await makeLead(testDb(), { clientId: c.id, title: 'Sales Ops Analyst', status: 'VERIFIED', verificationStatus: 'VALID' });
    deps.llm.on('icp-score', (req) => {
      const content = req.messages.at(-1)!.content;
      return content.includes('VP Sales') ? { score: 0.6, reason: 'decision maker' } : { score: 0.3, reason: 'not a buyer' };
    });

    expect(await scoreLead(tenant(c.id), deps, good.id)).toMatchObject({ status: 'QUALIFIED', score: 0.6 });
    expect(await scoreLead(tenant(c.id), deps, weak.id)).toMatchObject({ status: 'DISQUALIFIED', stage: 'llm', score: 0.3 });

    const prompt = JSON.parse(deps.llm.calls[0]!.messages.at(-1)!.content);
    expect(prompt).toMatchObject({ seller_offer: c.offer, ideal_customer_profile: 'Sales leaders at B2B software companies', lead: { title: 'VP Sales' } });
  });

  it('skips leads that are not VERIFIED', async () => {
    const c = await client();
    const lead = await makeLead(testDb(), { clientId: c.id, status: 'NEW' });
    expect(await scoreLead(tenant(c.id), deps, lead.id)).toEqual({ status: 'SKIPPED' });
  });
});

describe('end to end (M4 acceptance)', () => {
  it('INVALID, CATCH_ALL and RISKY leads never reach QUALIFIED', async () => {
    const c = await client();
    await importCsv(c.id);
    deps.verifier.verdicts.set('bob@beta.io', 'CATCH_ALL');
    deps.verifier.verdicts.set('dan@gmail.com', 'RISKY');
    deps.verifier.verdicts.set('carol@competitor.com', 'INVALID');
    await drainPipeline();

    const byEmail = Object.fromEntries(
      (await testDb().lead.findMany({ where: { clientId: c.id } })).map((l) => [l.email, [l.status, l.verificationStatus]]),
    );
    expect(byEmail).toEqual({
      'jane@acme.com': ['QUALIFIED', 'VALID'],
      'bob@beta.io': ['INVALID', 'CATCH_ALL'],
      'carol@competitor.com': ['INVALID', 'INVALID'],
      'dan@gmail.com': ['INVALID', 'RISKY'],
      'frank@gamma.dev': ['DISQUALIFIED', 'VALID'],
    });

    const stats = (await api.call('GET', `/clients/${c.id}/leads/stats`)).json();
    expect(stats).toEqual({ QUALIFIED: 1, INVALID: 3, DISQUALIFIED: 1 });
  });

  it('the database refuses to advance a lead without a VALID verdict', async () => {
    const c = await client();
    const lead = await makeLead(testDb(), { clientId: c.id, status: 'INVALID', verificationStatus: 'CATCH_ALL' });
    for (const status of ['VERIFIED', 'QUALIFIED', 'RESEARCHED', 'ENROLLED'] as const) {
      await expect(testDb().lead.update({ where: { id: lead.id }, data: { status } })).rejects.toThrow(/Lead_progress_requires_valid_email/);
    }
  });
});

describe('pipeline sweep and operator endpoints', () => {
  it('re-queues stuck NEW and VERIFIED leads, but gives up after 48 hours', async () => {
    const c = await client();
    const now = deps.now().getTime();
    const stuckNew = await makeLead(testDb(), { clientId: c.id, status: 'NEW', createdAt: new Date(now - 3_600_000), updatedAt: new Date(now - 3_600_000) });
    const stuckVerified = await makeLead(testDb(), { clientId: c.id, status: 'VERIFIED', verificationStatus: 'VALID', createdAt: new Date(now - 3_600_000), updatedAt: new Date(now - 3_600_000) });
    await makeLead(testDb(), { clientId: c.id, status: 'NEW', createdAt: new Date(now - 3 * 86_400_000), updatedAt: new Date(now - 3 * 86_400_000) });
    await makeLead(testDb(), { clientId: c.id, status: 'NEW', createdAt: new Date(now - 60_000), updatedAt: new Date(now - 60_000) });

    // updatedAt is set by Prisma on write; pin it for the test.
    await testDb().$executeRaw`UPDATE "Lead" SET "updatedAt" = "createdAt" WHERE "clientId" = ${c.id}::uuid`;

    expect(await sweepLeadPipeline(testDb(), deps)).toMatchObject({ verify: 1, score: 1 });
    expect(deps.jobs.take(QUEUES.leadVerify)).toEqual([{ clientId: c.id, leadIds: [stuckNew.id] }]);
    expect(deps.jobs.take(QUEUES.leadIcpScore)).toEqual([{ clientId: c.id, leadId: stuckVerified.id }]);
    expect(await sweepLeadPipeline(testDb(), deps)).toMatchObject({ verify: 0, score: 0 });
  });

  it('requeue re-queues every NEW and VERIFIED lead of one client only', async () => {
    const a = await client();
    const b = await client();
    await makeLead(testDb(), { clientId: a.id, status: 'NEW' });
    await makeLead(testDb(), { clientId: b.id, status: 'NEW' });
    const res = await api.call('POST', `/clients/${a.id}/leads/requeue`);
    expect(res.json()).toMatchObject({ verify: 1, score: 0 });
    expect(deps.jobs.take(QUEUES.leadVerify).map((j) => j.clientId)).toEqual([a.id]);
  });

  it('lists leads without heavy payloads and shows one lead in full', async () => {
    const c = await client();
    await importCsv(c.id);
    const list = (await api.call('GET', `/clients/${c.id}/leads?status=NEW&q=JANE`)).json();
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).not.toHaveProperty('rawPayload');
    const one = (await api.call('GET', `/clients/${c.id}/leads/${list.data[0].id}`)).json();
    expect(one.rawPayload).toMatchObject({ Email: 'jane@acme.com', 'First Name': 'Jane' });
  });
});
