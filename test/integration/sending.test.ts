import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SmtpSendError } from '../../src/adapters/smtp/index.js';
import { runSendTick, type Reservation } from '../../src/modules/scheduling/index.js';
import { reconcileSends, sendStep } from '../../src/modules/sending/index.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeCampaign, makeClient, makeDomain, makeDraft, makeEnrollment, makeLead, makeMailbox, makeSequenceStep } from '../helpers/factories.js';
import { testApp } from '../helpers/app.js';
import { mockDeps, type MockDeps } from '../helpers/deps.js';

let deps: MockDeps & { random: () => number };
let api: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => {
  deps = Object.assign(mockDeps(), { random: () => 0 });
  api = await testApp(deps);
});
afterAll(async () => {
  await api.app.close();
});

const T0 = new Date('2026-03-02T15:00:00Z'); // Monday
const MIN = 60_000;
const tenant = (clientId: string) => ({ db: scoped(clientId), clientId });

beforeEach(() => {
  deps.clock.now = T0;
  deps.random = () => 0; // 4-minute jitter
  deps.transport.sent.length = 0;
  deps.transport.sendFailures.clear();
  deps.transport.accountFailures.clear();
  deps.reader.sentMessageIds.clear();
  deps.notifier.clear();
});

const advance = (ms: number) => {
  deps.clock.now = new Date(deps.clock.now.getTime() + ms);
};

interface World {
  clientId: string;
  campaignId: string;
  mailboxes: Array<{ id: string; email: string }>;
  enrollments: string[];
}

/** An ACTIVE client sending all day, every day, with N mailboxes and M enrollments due now. */
async function world(opts: { mailboxes?: number; leads?: number; quota?: number; steps?: number; requireApproved?: boolean; signature?: string; cap?: number } = {}): Promise<World> {
  const db = testDb();
  const c = await makeClient(db, {
    status: 'ACTIVE',
    forwardingEmail: 'sales@client.com',
    timezone: 'UTC',
    senderPersona: { name: 'Alex', role: 'Founder', ...(opts.signature ? { signature: opts.signature } : {}) },
  });
  const campaign = await makeCampaign(db, {
    clientId: c.id,
    status: 'ACTIVE',
    timezone: 'UTC',
    sendDays: [1, 2, 3, 4, 5, 6, 7],
    windowStartMin: 0,
    windowEndMin: 1440,
    ...(opts.cap ? { dailySendCap: opts.cap } : {}),
  });
  const steps = opts.steps ?? 3;
  for (let n = 1; n <= steps; n++) await makeSequenceStep(db, { campaignId: campaign.id, stepNumber: n, delayDays: n === 1 ? 0 : 2 });
  const domain = await makeDomain(db, { clientId: c.id, status: 'ACTIVE', ownershipType: 'BYO' });
  const mailboxes = [];
  for (let i = 0; i < (opts.mailboxes ?? 2); i++) {
    mailboxes.push(await makeMailbox(db, { domainId: domain.id, status: 'ACTIVE', dailyQuota: opts.quota ?? 30, lastSentAt: new Date(T0.getTime() - (10 - i) * MIN) }));
  }
  const enrollments = [];
  for (let i = 0; i < (opts.leads ?? 1); i++) {
    const lead = await makeLead(db, { clientId: c.id, status: 'ENROLLED', verificationStatus: 'VALID' });
    const e = await makeEnrollment(db, { clientId: c.id, campaignId: campaign.id, leadId: lead.id, status: 'ACTIVE', nextStep: 1, nextSendAt: new Date(T0.getTime() - (i + 1) * 1000) });
    for (let n = 1; n <= steps; n++) {
      await makeDraft(db, {
        enrollmentId: e.id,
        stepNumber: n,
        subject: n === 1 ? 'Payroll at Acme' : null,
        bodyText: `Hi Jane,\n\nStep ${n}.\n\nAlex`,
        status: opts.requireApproved === false && n === 1 ? 'PENDING_APPROVAL' : 'APPROVED',
      });
    }
    enrollments.push(e.id);
  }
  return { clientId: c.id, campaignId: campaign.id, mailboxes: mailboxes.map((m) => ({ id: m.id, email: m.email })), enrollments };
}

const tick = () => runSendTick(testDb(), deps);
const send = (r: Reservation, finalAttempt = true) => sendStep(tenant(r.clientId), deps, r, { finalAttempt });
const enrollment = (id: string) => testDb().campaignEnrollment.findUniqueOrThrow({ where: { id } });
const statFor = async (mailboxId: string) => (await testDb().mailboxDailyStat.findFirst({ where: { mailboxId } }))?.sentCount ?? 0;

describe('send tick', () => {
  it('spreads step 1 across mailboxes, least recently used first, one per mailbox per tick', async () => {
    const w = await world({ mailboxes: 2, leads: 3 });
    const r = await tick();
    expect(r).toHaveLength(2);
    // Mailbox 0 was used longest ago, so the oldest-due enrollment goes there.
    expect(r.map((x) => [x.enrollmentId, x.mailboxId])).toEqual([
      [w.enrollments[2], w.mailboxes[0]!.id],
      [w.enrollments[1], w.mailboxes[1]!.id],
    ]);
    const mb = await testDb().mailbox.findUniqueOrThrow({ where: { id: w.mailboxes[0]!.id } });
    expect(mb.nextAvailableAt?.toISOString()).toBe(new Date(T0.getTime() + 4 * MIN).toISOString());
    expect(await statFor(w.mailboxes[0]!.id)).toBe(1);
    expect(await tick()).toEqual([]); // both mailboxes inside their jitter window
  });

  it('does nothing outside the send window or for a paused client', async () => {
    const w = await world();
    await testDb().campaign.update({ where: { id: w.campaignId }, data: { sendDays: [2] } }); // Tuesdays only
    expect(await tick()).toEqual([]);
    await testDb().campaign.update({ where: { id: w.campaignId }, data: { sendDays: [1] } });
    await testDb().client.update({ where: { id: w.clientId }, data: { status: 'PAUSED' } });
    expect(await tick()).toEqual([]);
  });

  it('holds a step whose draft is not approved, and sends it once approved', async () => {
    const w = await world({ requireApproved: false });
    expect(await tick()).toEqual([]);
    await testDb().emailDraft.updateMany({ where: { enrollmentId: w.enrollments[0] }, data: { status: 'APPROVED' } });
    expect(await tick()).toHaveLength(1);
  });

  it('respects the campaign daily cap', async () => {
    await world({ mailboxes: 3, leads: 5, cap: 2 });
    expect(await tick()).toHaveLength(2);
  });
});

describe('M6 acceptance', () => {
  it('running the same send job twice sends exactly once', async () => {
    await world();
    const [r] = await tick();
    expect(await send(r!)).toMatchObject({ outcome: 'SENT' });
    expect(await send(r!)).toMatchObject({ outcome: 'SKIPPED' });
    expect(deps.transport.sent).toHaveLength(1);
    expect(await testDb().sentEmail.count()).toBe(1);
  });

  it('a crash between claim and finalise never produces a second send', async () => {
    const w = await world();
    const [r] = await tick();
    // Simulate the worker dying after the claim committed: the SENDING row is there, the send was not recorded.
    deps.transport.sendFailures.set('__never__', new SmtpSendError('TRANSIENT', 'x'));
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    await testDb().sentEmail.create({
      data: {
        clientId: w.clientId,
        enrollmentId: r!.enrollmentId,
        leadId: lead.id,
        mailboxId: r!.mailboxId,
        stepNumber: 1,
        status: 'SENDING',
        messageId: '<crashed@try.example.com>',
        fromEmail: w.mailboxes[0]!.email,
        toEmail: lead.email,
        subject: 'Payroll at Acme',
        bodyText: 'x',
        claimedAt: deps.now(),
      },
    });

    expect(await send(r!)).toMatchObject({ outcome: 'UNCERTAIN' });
    expect(deps.transport.sent).toHaveLength(0);

    // The reconciler finds it in the Sent folder: recorded as SENT, the sequence moves on, nothing resent.
    deps.reader.sentMessageIds.add('<crashed@try.example.com>');
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ confirmedSent: 1 });
    expect(await enrollment(r!.enrollmentId)).toMatchObject({ nextStep: 2, rootMessageId: '<crashed@try.example.com>' });
    advance(3 * 86_400_000);
    expect((await tick()).map((x) => x.stepNumber)).toEqual([2]);
    expect(deps.transport.sent).toHaveLength(0);
  });

  it('an uncertain send not found in the Sent folder is released after 30 minutes and sent once', async () => {
    await world();
    const [r] = await tick();
    deps.transport.sendFailures.set((await testDb().lead.findFirstOrThrow()).email, new SmtpSendError('UNCERTAIN', 'socket closed after DATA'));
    expect(await send(r!)).toMatchObject({ outcome: 'UNCERTAIN' });

    expect(await reconcileSends(testDb(), deps)).toMatchObject({ unresolved: 1 }); // inside the grace period
    advance(31 * MIN);
    // No earlier sent message from this mailbox to prove the lookup works: not trusted, operator alerted once.
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ unresolved: 1, confirmedNotSent: 0 });
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ unresolved: 1 });
    expect(deps.notifier.alerts.filter((a) => a.action === 'email.uncertain')).toHaveLength(1);
    // The operator checked the mailbox: not sent.
    const row = await testDb().sentEmail.findFirstOrThrow();
    const resolved = await api.call('POST', `/clients/${r!.clientId}/sent-emails/${row.id}/resolve`, { sent: false, reason: 'not in Sent' });
    expect(resolved.json()).toMatchObject({ status: 'FAILED' });

    deps.transport.sendFailures.clear();
    const [again] = await tick();
    expect(await send(again!)).toMatchObject({ outcome: 'SENT' });
    expect(deps.transport.sent).toHaveLength(1);
    expect(await testDb().sentEmail.count()).toBe(1); // the same row was reused, never a second insert
  });

  it('concurrent ticks never exceed a mailbox quota or double-book its jitter window', async () => {
    const w = await world({ mailboxes: 2, leads: 12, quota: 3 });
    const all: Reservation[] = [];
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all([tick(), tick(), tick()]);
      const flat = results.flat();
      // Within one moment, each mailbox is reserved at most once across all ticks.
      expect(new Set(flat.map((r) => r.mailboxId)).size).toBe(flat.length);
      all.push(...flat);
      advance(12 * MIN);
    }
    for (const m of w.mailboxes) {
      expect(all.filter((r) => r.mailboxId === m.id).length).toBeLessThanOrEqual(3);
      expect(await statFor(m.id)).toBeLessThanOrEqual(3);
    }
    expect(all).toHaveLength(6);
    expect(new Set(all.map((r) => r.enrollmentId)).size).toBe(6);
  });

  it('follow-ups use the pinned mailbox and carry In-Reply-To and References', async () => {
    const w = await world({ mailboxes: 2, steps: 3, signature: 'Alex Rivera\nAcme Payroll' });
    const [r1] = await tick();
    await send(r1!);
    const first = deps.transport.sent[0]!.email;
    expect(first.text).toBe('Hi Jane,\n\nStep 1.\n\nAlex\n\nAlex Rivera\nAcme Payroll');

    // Make the other mailbox the least recently used: the follow-up must still use the pinned one.
    await testDb().mailbox.update({ where: { id: w.mailboxes.find((m) => m.id !== r1!.mailboxId)!.id }, data: { lastSentAt: new Date(0) } });
    advance(2 * 86_400_000 + MIN);
    const [r2] = await tick();
    expect(r2).toMatchObject({ stepNumber: 2, mailboxId: r1!.mailboxId });
    await send(r2!);
    const second = deps.transport.sent[1]!;
    expect(second.email).toMatchObject({ subject: 'Re: Payroll at Acme', inReplyTo: first.messageId, references: [first.messageId] });
    expect(second.account.username).toBe(deps.transport.sent[0]!.account.username);

    advance(2 * 86_400_000 + MIN);
    const [r3] = await tick();
    await send(r3!);
    const third = deps.transport.sent[2]!.email;
    expect(third).toMatchObject({ subject: 'Re: Payroll at Acme', inReplyTo: second.email.messageId, references: [first.messageId, second.email.messageId] });
    expect(await enrollment(r1!.enrollmentId)).toMatchObject({ status: 'COMPLETED', nextStep: 4 });
    expect(await testDb().emailDraft.count({ where: { enrollmentId: r1!.enrollmentId, status: 'SENT' } })).toBe(3);
  });

  it('with one mailbox paused, new leads flow to the others and pinned threads are held', async () => {
    const w = await world({ mailboxes: 2, leads: 3 });
    const [r1] = await tick();
    await send(r1!);
    const pausedId = r1!.mailboxId;
    await testDb().mailbox.update({ where: { id: pausedId }, data: { status: 'PAUSED', pauseReason: 'BOUNCE_RATE' } });

    advance(12 * MIN);
    const next = await tick();
    expect(next.every((r) => r.mailboxId !== pausedId)).toBe(true);
    expect(next).toHaveLength(1);

    // The enrollment pinned to the paused mailbox is held, and resumes when it comes back.
    advance(2 * 86_400_000);
    await tick();
    expect((await enrollment(r1!.enrollmentId)).status).toBe('HELD');
    await testDb().mailbox.update({ where: { id: pausedId }, data: { status: 'ACTIVE', pauseReason: null } });
    const resumed = await tick();
    expect((await enrollment(r1!.enrollmentId)).status).toBe('ACTIVE');
    expect(resumed.find((r) => r.enrollmentId === r1!.enrollmentId)).toMatchObject({ mailboxId: pausedId, stepNumber: 2 });
    expect(w.enrollments).toContain(r1!.enrollmentId);
  });

  it('a reservation whose job never runs is released, and the quota unit returns', async () => {
    const w = await world({ mailboxes: 1 });
    const [r] = await tick();
    expect(await statFor(w.mailboxes[0]!.id)).toBe(1);

    advance(10 * MIN);
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ released: 0 });
    advance(6 * MIN);
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ released: 1 });
    expect(await statFor(w.mailboxes[0]!.id)).toBe(0);
    expect(await enrollment(r!.enrollmentId)).toMatchObject({ reservedAt: null, mailboxId: null });
    // The stale job, if it runs now, finds nothing reserved.
    expect(await send(r!)).toMatchObject({ outcome: 'SKIPPED' });

    // Re-reserved: whichever of the stale and the new job runs first sends; the other does nothing.
    const [again] = await tick();
    expect(again).toMatchObject({ enrollmentId: r!.enrollmentId, mailboxId: r!.mailboxId });
    expect(await send(r!)).toMatchObject({ outcome: 'SENT' });
    expect(await send(again!)).toMatchObject({ outcome: 'SKIPPED' });
    expect(deps.transport.sent).toHaveLength(1);
  });

  it('a SENDER_REFUSED failure pauses the mailbox and releases the lead, without counting a bounce', async () => {
    const w = await world({ mailboxes: 1 });
    const [r] = await tick();
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    deps.transport.sendFailures.set(lead.email, new SmtpSendError('SENDER_REFUSED', '5.4.5 Daily user sending limit exceeded', 550, undefined, 'MAIL FROM'));

    expect(await send(r!)).toMatchObject({ outcome: 'FAILED', kind: 'SENDER_REFUSED' });
    expect(await testDb().mailbox.findUniqueOrThrow({ where: { id: r!.mailboxId } })).toMatchObject({ status: 'PAUSED', pauseReason: 'SENDER_REFUSED' });
    expect(await testDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ status: 'ENROLLED' });
    expect(await enrollment(r!.enrollmentId)).toMatchObject({ status: 'ACTIVE', mailboxId: r!.mailboxId, reservedAt: null });
    expect((await testDb().mailboxDailyStat.findFirstOrThrow({ where: { mailboxId: r!.mailboxId } }))).toMatchObject({ sentCount: 0, bounceCount: 0 });
    expect(await testDb().suppressionEntry.count()).toBe(0);
    expect(deps.notifier.alerts).toMatchObject([{ severity: 'critical', action: 'mailbox.paused' }]);
  });
});

describe('M6 review fixes', () => {
  it('trusts "not in the Sent folder" only when the lookup finds a known-sent message from the same mailbox', async () => {
    const w = await world({ mailboxes: 1, leads: 2 });
    const [first] = await tick();
    await send(first!);
    deps.reader.sentMessageIds.add(deps.transport.sent[0]!.email.messageId);

    advance(12 * MIN);
    const [second] = await tick();
    const lead2 = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId, id: { not: (await enrollment(first!.enrollmentId)).leadId } } });
    deps.transport.sendFailures.set(lead2.email, new SmtpSendError('UNCERTAIN', 'socket closed after DATA'));
    expect(await send(second!)).toMatchObject({ outcome: 'UNCERTAIN' });
    advance(31 * MIN);
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ confirmedNotSent: 1 });
    expect(await enrollment(second!.enrollmentId)).toMatchObject({ status: 'ACTIVE', reservedAt: null });
  });

  it('an in-flight send is not offered again: neither UNCERTAIN nor awaiting a retry', async () => {
    const w = await world({ mailboxes: 1 });
    const [r] = await tick();
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    deps.transport.sendFailures.set(lead.email, new SmtpSendError('TRANSIENT', '421 later', 421));
    expect(await send(r!, false)).toMatchObject({ outcome: 'RETRY' });
    advance(5 * MIN);
    expect(await tick()).toEqual([]);
    expect(await statFor(r!.mailboxId)).toBe(1);

    deps.transport.sendFailures.set(lead.email, new SmtpSendError('UNCERTAIN', 'timeout after DATA'));
    expect(await send(r!, false)).toMatchObject({ outcome: 'UNCERTAIN' });
    advance(12 * MIN);
    expect(await tick()).toEqual([]);
  });

  it('releases a failed step whose retry never ran', async () => {
    const w = await world({ mailboxes: 1 });
    const [r] = await tick();
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    deps.transport.sendFailures.set(lead.email, new SmtpSendError('TRANSIENT', '421 later', 421));
    await send(r!, false); // the retry job is then lost
    advance(31 * MIN);
    expect(await reconcileSends(testDb(), deps)).toMatchObject({ lostRetries: 1 });
    expect(await statFor(r!.mailboxId)).toBe(0);
    deps.transport.sendFailures.clear();
    const [again] = await tick();
    expect(await send(again!)).toMatchObject({ outcome: 'SENT' });
    expect(await testDb().sentEmail.count()).toBe(1);
  });

  it('a refused message stays with its mailbox instead of pausing every mailbox in turn', async () => {
    const w = await world({ mailboxes: 3 });
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    deps.transport.sendFailures.set(lead.email, new SmtpSendError('SENDER_REFUSED', '5.7.1 message rejected by policy', 554, undefined, 'DATA'));
    for (let i = 0; i < 5; i++) {
      for (const r of await tick()) await send(r);
      advance(12 * MIN);
    }
    expect(await testDb().mailbox.count({ where: { clientId: w.clientId, status: 'PAUSED' } })).toBe(1);
    expect((await enrollment(w.enrollments[0]!)).status).toBe('HELD');
    expect(deps.transport.sent).toHaveLength(0);
  });

  it('enrollments blocked on unapproved drafts cannot starve newer sendable ones', async () => {
    const w = await world({ mailboxes: 2, leads: 13, requireApproved: false });
    // Only the newest-due enrollment is approved; twelve older ones are blocked.
    const newest = w.enrollments[0]!;
    await testDb().emailDraft.updateMany({ where: { enrollmentId: newest }, data: { status: 'APPROVED' } });
    const r = await tick();
    expect(r.map((x) => x.enrollmentId)).toEqual([newest]);
  });
});

describe('send failures', () => {
  it('a recipient rejection is a hard bounce: lead bounced, address suppressed, counted', async () => {
    const w = await world();
    const [r] = await tick();
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    deps.transport.sendFailures.set(lead.email, new SmtpSendError('RECIPIENT_REJECTED', '5.1.1 no such user', 550, undefined, 'RCPT TO'));
    expect(await send(r!)).toMatchObject({ outcome: 'FAILED', kind: 'RECIPIENT_REJECTED' });
    expect(await testDb().lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ status: 'BOUNCED' });
    expect(await enrollment(r!.enrollmentId)).toMatchObject({ status: 'BOUNCED' });
    expect(await testDb().suppressionEntry.findFirstOrThrow({ where: { clientId: w.clientId } })).toMatchObject({ value: lead.email, reason: 'HARD_BOUNCE' });
    expect(await testDb().mailboxDailyStat.findFirstOrThrow({ where: { mailboxId: r!.mailboxId } })).toMatchObject({ sentCount: 1, bounceCount: 1 });
    expect(await testDb().sentEmail.findFirstOrThrow()).toMatchObject({ status: 'BOUNCED', errorCode: 'RECIPIENT_REJECTED' });
  });

  it('an auth failure pauses the mailbox', async () => {
    const w = await world({ mailboxes: 1 });
    const [r] = await tick();
    deps.transport.failAuth(w.mailboxes[0]!.email);
    expect(await send(r!)).toMatchObject({ outcome: 'FAILED', kind: 'AUTH' });
    expect(await testDb().mailbox.findUniqueOrThrow({ where: { id: r!.mailboxId } })).toMatchObject({ status: 'PAUSED', pauseReason: 'AUTH_FAILURE', authFailures: 1 });
  });

  it('retries a transient failure on the same row, then sends once', async () => {
    const w = await world();
    const [r] = await tick();
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    deps.transport.sendFailures.set(lead.email, new SmtpSendError('TRANSIENT', '421 try later', 421));
    expect(await send(r!, false)).toMatchObject({ outcome: 'RETRY' });
    expect(await testDb().sentEmail.findFirstOrThrow()).toMatchObject({ status: 'FAILED', attempts: 1 });

    deps.transport.sendFailures.clear();
    expect(await send(r!, false)).toMatchObject({ outcome: 'SENT' });
    expect(await testDb().sentEmail.findFirstOrThrow()).toMatchObject({ status: 'SENT', attempts: 2 });
    expect(deps.transport.sent).toHaveLength(1);
  });

  it('cancels instead of sending to a lead suppressed after scheduling', async () => {
    const w = await world();
    const [r] = await tick();
    const lead = await testDb().lead.findFirstOrThrow({ where: { clientId: w.clientId } });
    await api.call('POST', `/clients/${w.clientId}/suppressions`, { value: lead.email, reason: 'UNSUBSCRIBE' });
    expect(await send(r!)).toMatchObject({ outcome: 'ABORTED' });
    expect(deps.transport.sent).toHaveLength(0);
    expect(await enrollment(r!.enrollmentId)).toMatchObject({ status: 'CANCELLED' });
    expect(await statFor(r!.mailboxId)).toBe(0);
  });
});

describe('operator endpoints', () => {
  it('lists sent emails and cancels an enrollment, releasing its reservation', async () => {
    const w = await world({ leads: 2 });
    const [r1, r2] = await tick();
    await send(r1!);
    const list = (await api.call('GET', `/clients/${w.clientId}/sent-emails?status=SENT`)).json();
    expect(list.data).toHaveLength(1);

    const cancel = await api.call('POST', `/clients/${w.clientId}/campaigns/${w.campaignId}/enrollments/${r2!.enrollmentId}/cancel`, { reason: 'client asked' });
    expect(cancel.json()).toMatchObject({ status: 'CANCELLED', reservedAt: null });
    expect(await send(r2!)).toMatchObject({ outcome: 'SKIPPED' });
  });
});
