import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testDb } from '../helpers/db.js';
import { makeClient, makeEnrollment } from '../helpers/factories.js';
import { testApp } from '../helpers/app.js';

let api: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  api = await testApp();
});
afterAll(async () => {
  await api.app.close();
});

const steps = [
  { delayDays: 0, instructions: 'Open with a specific observation.' },
  { delayDays: 3, instructions: 'Short bump with one new proof point.' },
  { delayDays: 4, instructions: 'Break-up email.' },
];

async function activeClient() {
  return makeClient(testDb(), { status: 'ACTIVE', forwardingEmail: 'sales@acme.com', timezone: 'Europe/Berlin', requireDraftApproval: false });
}

async function createCampaign(clientId: string, body: Record<string, unknown> = {}) {
  const res = await api.call('POST', `/clients/${clientId}/campaigns`, { name: `Q1 ${Math.random()}`, steps, ...body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

describe('campaign CRUD', () => {
  it('creates a DRAFT campaign with numbered steps and client defaults', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id);
    expect(campaign).toMatchObject({
      status: 'DRAFT',
      timezone: 'Europe/Berlin',
      requireApproval: false,
      sendDays: [1, 2, 3, 4, 5],
      windowStartMin: 540,
      windowEndMin: 1020,
    });
    expect(campaign.steps.map((s: { stepNumber: number; maxWords: number }) => [s.stepNumber, s.maxWords])).toEqual([
      [1, 125],
      [2, 125],
      [3, 125],
    ]);
  });

  it('validates the window and step delays', async () => {
    const c = await activeClient();
    const badWindow = await api.call('POST', `/clients/${c.id}/campaigns`, { name: 'x', windowStartMin: 600, windowEndMin: 600 });
    expect(badWindow.statusCode).toBe(400);
    const badDelay = await api.call('POST', `/clients/${c.id}/campaigns`, { name: 'y', steps: [{ delayDays: 2, instructions: 'x' }] });
    expect(badDelay.statusCode).toBe(400);
    expect(badDelay.json().error.details.issues[0].path).toBe('steps.0.delayDays');
    const tooMany = await api.call('POST', `/clients/${c.id}/campaigns`, {
      name: 'z',
      steps: [{ delayDays: 0, instructions: 'x' }, ...Array.from({ length: 6 }, () => ({ delayDays: 2, instructions: 'x' }))],
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it('rejects a duplicate name within a client but allows it across clients', async () => {
    const a = await activeClient();
    const b = await activeClient();
    await createCampaign(a.id, { name: 'Same' });
    expect((await api.call('POST', `/clients/${a.id}/campaigns`, { name: 'Same' })).statusCode).toBe(409);
    await createCampaign(b.id, { name: 'Same' });
  });

  it('hides one client’s campaigns from another', async () => {
    const a = await activeClient();
    const b = await activeClient();
    const campaign = await createCampaign(a.id);
    expect((await api.call('GET', `/clients/${b.id}/campaigns/${campaign.id}`)).statusCode).toBe(404);
    expect((await api.call('PATCH', `/clients/${b.id}/campaigns/${campaign.id}`, { name: 'hijack' })).statusCode).toBe(404);
    expect((await api.call('GET', `/clients/${b.id}/campaigns`)).json().data).toEqual([]);
  });

  it('updates fields and checks the window against stored values', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id);
    const ok = await api.call('PATCH', `/clients/${c.id}/campaigns/${campaign.id}`, { sendDays: [5, 1, 3], dailySendCap: 40 });
    expect(ok.json()).toMatchObject({ sendDays: [1, 3, 5], dailySendCap: 40 });
    expect((await api.call('PATCH', `/clients/${c.id}/campaigns/${campaign.id}`, { windowStartMin: 1100 })).statusCode).toBe(400);
  });
});

describe('campaign lifecycle', () => {
  it('activates only with an active client and at least one step', async () => {
    const onboarding = await makeClient(testDb());
    const blocked = await createCampaign(onboarding.id);
    const res = await api.call('POST', `/clients/${onboarding.id}/campaigns/${blocked.id}/status`, { status: 'ACTIVE' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.unmet).toEqual(['client must be ACTIVE']);

    const c = await activeClient();
    const empty = await createCampaign(c.id, { steps: undefined });
    expect((await api.call('POST', `/clients/${c.id}/campaigns/${empty.id}/status`, { status: 'ACTIVE' })).json().error.details.unmet).toEqual([
      'campaign needs at least one sequence step',
    ]);

    const ready = await createCampaign(c.id);
    const activated = await api.call('POST', `/clients/${c.id}/campaigns/${ready.id}/status`, { status: 'ACTIVE' });
    expect(activated.json().status).toBe('ACTIVE');
    expect(await testDb().auditLog.count({ where: { action: 'campaign.status_changed' } })).toBe(1);
  });

  it('enforces the transition table', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id);
    const go = (status: string) => api.call('POST', `/clients/${c.id}/campaigns/${campaign.id}/status`, { status });
    expect((await go('PAUSED')).statusCode).toBe(409);
    expect((await go('ACTIVE')).statusCode).toBe(200);
    expect((await go('DRAFT')).statusCode).toBe(409);
    expect((await go('PAUSED')).statusCode).toBe(200);
    expect((await go('ARCHIVED')).statusCode).toBe(200);
    expect((await api.call('PATCH', `/clients/${c.id}/campaigns/${campaign.id}`, { name: 'late' })).statusCode).toBe(409);
  });

  it('deletes only unused drafts', async () => {
    const c = await activeClient();
    const unused = await createCampaign(c.id);
    expect((await api.call('DELETE', `/clients/${c.id}/campaigns/${unused.id}`)).statusCode).toBe(204);
    expect(await testDb().sequenceStep.count({ where: { campaignId: unused.id } })).toBe(0);

    const used = await createCampaign(c.id);
    await makeEnrollment(testDb(), { clientId: c.id, campaignId: used.id });
    expect((await api.call('DELETE', `/clients/${c.id}/campaigns/${used.id}`)).statusCode).toBe(409);
  });
});

describe('sequence steps', () => {
  it('adds, replaces and deletes steps while DRAFT, renumbering after a delete', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id);
    const base = `/clients/${c.id}/campaigns/${campaign.id}/steps`;

    const added = await api.call('POST', base, { delayDays: 5, instructions: 'Fourth touch.' });
    expect(added.json().stepNumber).toBe(4);

    expect((await api.call('DELETE', `${base}/2`)).statusCode).toBe(204);
    const after = (await api.call('GET', base)).json();
    expect(after.map((s: { stepNumber: number; instructions: string }) => [s.stepNumber, s.instructions])).toEqual([
      [1, 'Open with a specific observation.'],
      [2, 'Break-up email.'],
      [3, 'Fourth touch.'],
    ]);

    const replaced = await api.call('PUT', base, { steps: [{ delayDays: 0, instructions: 'Only step.' }] });
    expect(replaced.json()).toHaveLength(1);
  });

  it('refuses to delete step 1 when that would leave a delayed first step', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id);
    expect((await api.call('DELETE', `/clients/${c.id}/campaigns/${campaign.id}/steps/1`)).statusCode).toBe(400);
  });

  it('locks the structure once active but still allows content edits', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id);
    const base = `/clients/${c.id}/campaigns/${campaign.id}/steps`;
    await api.call('POST', `/clients/${c.id}/campaigns/${campaign.id}/status`, { status: 'ACTIVE' });

    expect((await api.call('POST', base, { delayDays: 2, instructions: 'x' })).statusCode).toBe(409);
    expect((await api.call('DELETE', `${base}/3`)).statusCode).toBe(409);
    expect((await api.call('PUT', base, { steps })).statusCode).toBe(409);

    const edited = await api.call('PATCH', `${base}/2`, { instructions: 'Sharper bump.', delayDays: 2 });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json()).toMatchObject({ stepNumber: 2, instructions: 'Sharper bump.', delayDays: 2 });
    expect((await api.call('PATCH', `${base}/1`, { delayDays: 1 })).statusCode).toBe(400);
    expect((await api.call('PATCH', `${base}/9`, { instructions: 'x' })).statusCode).toBe(404);
  });

  it('leaves omitted step fields untouched', async () => {
    const c = await activeClient();
    const campaign = await createCampaign(c.id, { steps: [{ delayDays: 0, instructions: 'x', maxWords: 90 }] });
    const res = await api.call('PATCH', `/clients/${c.id}/campaigns/${campaign.id}/steps/1`, { instructions: 'y' });
    expect(res.json()).toMatchObject({ instructions: 'y', maxWords: 90 });
  });
});
