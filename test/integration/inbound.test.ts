import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ImapAuthError, type FolderSync } from '../../src/adapters/imap/index.js';
import { SmtpSendError } from '../../src/adapters/smtp/index.js';
import { handoffReply } from '../../src/modules/handoff/index.js';
import { evaluateBounceRates } from '../../src/modules/health/index.js';
import { listPollableMailboxes, pollMailbox, processInbound } from '../../src/modules/inbound/index.js';
import { sweepInbound } from '../../src/pipeline/inbound.system.js';
import { QUEUES } from '../../src/queues/index.js';
import { runSendTick } from '../../src/modules/scheduling/index.js';
import { sendStep } from '../../src/modules/sending/index.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeCampaign, makeClient, makeDomain, makeDraft, makeEnrollment, makeLead, makeMailbox, makeSequenceStep } from '../helpers/factories.js';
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

const T0 = new Date('2026-03-02T15:00:00Z');
const DAY = 86_400_000;
const tenant = (clientId: string) => ({ db: scoped(clientId), clientId });

beforeEach(() => {
  deps.clock.now = T0;
  deps.transport.sent.length = 0;
  deps.transport.sendFailures.clear();
  deps.reader.pending.clear();
  deps.reader.authFailures.clear();
  deps.webhooks.posts.length = 0;
  deps.webhooks.status = 200;
  deps.notifier.clear();
  deps.llm.calls.length = 0;
  deps.llm.on('classify-reply', () => ({ classification: 'INTERESTED', confidence: 0.9, reason: 'asks for a call' }));
});

/** A client mid-sequence: step 1 sent from one mailbox, step 2 due in two days. */
async function midSequence(opts: { webhook?: boolean } = {}) {
  const db = testDb();
  const c = await makeClient(db, {
    status: 'ACTIVE',
    timezone: 'UTC',
    forwardingEmail: 'sales@client.example',
    ...(opts.webhook ? { forwardingWebhookUrl: 'https://crm.client.example/hooks/replies' } : {}),
  });
  const campaign = await makeCampaign(db, { clientId: c.id, status: 'ACTIVE', timezone: 'UTC', sendDays: [1, 2, 3, 4, 5, 6, 7], windowStartMin: 0, windowEndMin: 1440 });
  for (const n of [1, 2, 3]) await makeSequenceStep(db, { campaignId: campaign.id, stepNumber: n, delayDays: n === 1 ? 0 : 2 });
  const domain = await makeDomain(db, { clientId: c.id, status: 'ACTIVE', ownershipType: 'BYO' });
  const mailbox = await makeMailbox(db, { domainId: domain.id, status: 'ACTIVE', imapCursors: { INBOX: { uidValidity: '1', lastUid: '10' } } });
  const lead = await makeLead(db, { clientId: c.id, email: 'jane@prospect.example', status: 'ENROLLED', verificationStatus: 'VALID', firstName: 'Jane', companyName: 'Prospect Inc' });
  const e = await makeEnrollment(db, { clientId: c.id, campaignId: campaign.id, leadId: lead.id, status: 'ACTIVE', nextStep: 2, nextSendAt: new Date(T0.getTime() + 2 * DAY), mailboxId: mailbox.id });
  for (const n of [1, 2, 3]) await makeDraft(db, { enrollmentId: e.id, stepNumber: n, subject: n === 1 ? 'Payroll at Acme' : null, status: n === 1 ? 'SENT' : 'APPROVED' });
  const sent = await db.sentEmail.create({
    data: {
      clientId: c.id,
      enrollmentId: e.id,
      leadId: lead.id,
      mailboxId: mailbox.id,
      stepNumber: 1,
      status: 'SENT',
      messageId: `<step1-${Math.random().toString(36).slice(2, 10)}@try.example>`,
      fromEmail: mailbox.email,
      toEmail: lead.email,
      subject: 'Payroll at Acme',
      bodyText: 'Hi Jane, noticed the Berlin office.',
      sentAt: T0,
      claimedAt: T0,
    },
  });
  await db.mailboxDailyStat.create({ data: { clientId: c.id, mailboxId: mailbox.id, day: new Date('2026-03-02'), sentCount: 1 } });
  lastStep1 = sent.messageId;
  return { c, campaign, mailbox, lead, e, sent };
}

let uid = 10n;
const message = (raw: string): FolderSync => ({
  folder: 'INBOX',
  cursor: { uidValidity: 1n, lastUid: ++uid },
  reset: false,
  messages: [{ folder: 'INBOX', uidValidity: 1n, uid, receivedAt: new Date(), source: Buffer.from(raw.replace(/\r?\n/g, '\r\n')) }],
});
let lastStep1 = '';
const reply = (body: string, extra = '') =>
  message(`From: Jane <jane@prospect.example>\nTo: x@try.example\nSubject: Re: Payroll at Acme\nMessage-ID: <r${uid + 1n}@prospect.example>\nIn-Reply-To: ${lastStep1}\n${extra}\n${body}\n`);

/** Delivers one message to the mailbox, polls and processes it. */
async function receive(w: Awaited<ReturnType<typeof midSequence>>, sync: FolderSync) {
  deps.reader.pending.set(w.mailbox.username, [sync]);
  const { stored } = await pollMailbox(tenant(w.c.id), deps, w.mailbox.id);
  expect(stored).toHaveLength(1);
  const id = stored[0]!;
  return { id, outcome: await processInbound(tenant(w.c.id), deps, id) };
}
const enrollment = (id: string) => testDb().campaignEnrollment.findUniqueOrThrow({ where: { id } });

describe('polling', () => {
  it('stores new mail, advances the cursor, skips our own messages and drops duplicates', async () => {
    const w = await midSequence();
    const r = reply('Sounds good.');
    const own = message(`From: ${w.mailbox.email}\nSubject: x\n\nour own copy\n`);
    deps.reader.pending.set(w.mailbox.username, [r, own]);
    const first = await pollMailbox(tenant(w.c.id), deps, w.mailbox.id);
    expect(first.stored).toHaveLength(1);
    expect(deps.reader.fetchCalls.at(-1)).toMatchObject({ folders: ['INBOX', '\\Junk'], cursors: { INBOX: { uidValidity: 1n, lastUid: 10n } } });
    expect((await testDb().mailbox.findUniqueOrThrow({ where: { id: w.mailbox.id } })).imapCursors).toEqual({ INBOX: { uidValidity: '1', lastUid: String(uid) } });

    deps.reader.pending.set(w.mailbox.username, [r]);
    expect((await pollMailbox(tenant(w.c.id), deps, w.mailbox.id)).stored).toEqual([]);
  });

  it('a paused mailbox is still polled (M7 acceptance)', async () => {
    const w = await midSequence();
    await testDb().mailbox.update({ where: { id: w.mailbox.id }, data: { status: 'PAUSED', pauseReason: 'BOUNCE_RATE' } });
    expect((await listPollableMailboxes(testDb())).map((m) => m.mailboxId)).toContain(w.mailbox.id);
    const { outcome } = await receive(w, reply('Yes, interested.'));
    expect(outcome).toMatchObject({ outcome: 'REPLY', classification: 'INTERESTED' });
  });

  it('pauses a mailbox after three rejected IMAP logins', async () => {
    const w = await midSequence();
    deps.reader.authFailures.add(w.mailbox.username);
    for (let i = 0; i < 3; i++) expect(await pollMailbox(tenant(w.c.id), deps, w.mailbox.id)).toMatchObject({ authFailed: true });
    expect(await testDb().mailbox.findUniqueOrThrow({ where: { id: w.mailbox.id } })).toMatchObject({ status: 'PAUSED', pauseReason: 'AUTH_FAILURE' });
    expect(deps.notifier.alerts).toHaveLength(1);
    expect(new ImapAuthError('x')).toBeInstanceOf(Error);
  });
});

describe('M7 acceptance: a reply stops further steps even if a send job is already queued', () => {
  it('halts the enrollment, frees the reserved slot, and the queued job sends nothing', async () => {
    const w = await midSequence();
    deps.clock.now = new Date(T0.getTime() + 2 * DAY + 60_000);
    const [reservation] = await runSendTick(testDb(), { now: deps.now, random: () => 0 });
    expect(reservation).toMatchObject({ enrollmentId: w.e.id, stepNumber: 2 });

    await receive(w, reply('Thanks, interested!'));
    expect(await enrollment(w.e.id)).toMatchObject({ status: 'REPLIED', reservedAt: null, nextSendAt: null });

    expect(await sendStep(tenant(w.c.id), deps, reservation!, { finalAttempt: true })).toMatchObject({ outcome: 'SKIPPED' });
    expect(deps.transport.sent).toHaveLength(0);
  });

  it('the halt is committed before classification, so a model failure cannot let a step through', async () => {
    const w = await midSequence();
    deps.llm.on('classify-reply', () => {
      throw new Error('LLM down');
    });
    deps.reader.pending.set(w.mailbox.username, [reply('Interesting, tell me more')]);
    const { stored } = await pollMailbox(tenant(w.c.id), deps, w.mailbox.id);
    await expect(processInbound(tenant(w.c.id), deps, stored[0]!)).rejects.toThrow('LLM down');
    expect((await enrollment(w.e.id)).status).toBe('REPLIED');
  });

  it('a send that completes after the reply does not overwrite REPLIED', async () => {
    const w = await midSequence();
    deps.clock.now = new Date(T0.getTime() + 2 * DAY + 60_000);
    const [reservation] = await runSendTick(testDb(), { now: deps.now, random: () => 0 });
    // The reply lands while the SMTP call is in flight.
    const transportSend = deps.transport.send.bind(deps.transport);
    deps.transport.send = async (account, email) => {
      const res = await transportSend(account, email);
      await receive(w, reply('Interested'));
      return res;
    };
    try {
      expect(await sendStep(tenant(w.c.id), deps, reservation!, { finalAttempt: true })).toMatchObject({ outcome: 'SENT' });
    } finally {
      deps.transport.send = transportSend;
    }
    expect(await enrollment(w.e.id)).toMatchObject({ status: 'REPLIED', nextSendAt: null, nextStep: 3 });
  });
});

describe('classification effects', () => {
  it('INTERESTED marks the reply for handoff', async () => {
    const w = await midSequence();
    const { id, outcome } = await receive(w, reply('Yes, can we talk Thursday?'));
    expect(outcome).toEqual({ outcome: 'REPLY', classification: 'INTERESTED', handoff: true });
    expect(await testDb().inboundMessage.findUniqueOrThrow({ where: { id } })).toMatchObject({ handoffStatus: 'PENDING', enrollmentId: w.e.id, leadId: w.lead.id, sentEmailId: w.sent.id });
    const prompt = JSON.parse(deps.llm.calls[0]!.messages.at(-1)!.content);
    expect(prompt.reply).toBe('Yes, can we talk Thursday?');
  });

  it('OUT_OF_OFFICE resumes the sequence 7 days later', async () => {
    const w = await midSequence();
    deps.llm.on('classify-reply', () => ({ classification: 'OUT_OF_OFFICE', confidence: 0.95, reason: 'auto reply' }));
    await receive(w, reply('I am out of office until next week.', 'Auto-Submitted: auto-replied\n'));
    expect(await enrollment(w.e.id)).toMatchObject({ status: 'ACTIVE', nextStep: 2, nextSendAt: new Date(T0.getTime() + 7 * DAY) });
    expect(await testDb().inboundMessage.findFirstOrThrow({ where: { enrollmentId: w.e.id } })).toMatchObject({ type: 'AUTO_REPLY', classification: 'OUT_OF_OFFICE' });
  });

  it('NOT_INTERESTED suppresses the address and ends the sequence', async () => {
    const w = await midSequence();
    deps.llm.on('classify-reply', () => ({ classification: 'NOT_INTERESTED', confidence: 0.9, reason: 'declined' }));
    await receive(w, reply('We are all set, thanks.'));
    expect(await enrollment(w.e.id)).toMatchObject({ status: 'UNSUBSCRIBED' });
    expect(await testDb().lead.findUniqueOrThrow({ where: { id: w.lead.id } })).toMatchObject({ status: 'DO_NOT_CONTACT' });
    expect(await testDb().suppressionEntry.findFirstOrThrow({ where: { clientId: w.c.id } })).toMatchObject({ value: 'jane@prospect.example', reason: 'NOT_INTERESTED' });
  });

  it('honours explicit opt-out wording without asking the model', async () => {
    const w = await midSequence();
    const { outcome } = await receive(w, reply('Please remove me from your list.'));
    expect(outcome).toMatchObject({ classification: 'UNSUBSCRIBE', handoff: false });
    expect(deps.llm.calls).toHaveLength(0);
    expect(await testDb().suppressionEntry.findFirstOrThrow({ where: { clientId: w.c.id } })).toMatchObject({ reason: 'UNSUBSCRIBE' });
  });

  it('a low-confidence answer goes to a human as OTHER', async () => {
    const w = await midSequence();
    deps.llm.on('classify-reply', () => ({ classification: 'INTERESTED', confidence: 0.4, reason: 'maybe' }));
    const { outcome } = await receive(w, reply('Hmm.'));
    expect(outcome).toMatchObject({ classification: 'OTHER', handoff: false });
    expect((await enrollment(w.e.id)).status).toBe('REPLIED');
  });

  it('an operator correction to INTERESTED triggers the handoff', async () => {
    const w = await midSequence();
    deps.llm.on('classify-reply', () => ({ classification: 'OTHER', confidence: 0.9, reason: 'unclear' }));
    const { id } = await receive(w, reply('Who are you?'));
    const res = await api.call('POST', `/clients/${w.c.id}/inbound/${id}/classify`, { classification: 'INTERESTED' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ inbound: { classification: 'INTERESTED', handoffStatus: 'DELIVERED', imapUid: expect.any(String) }, handoff: { delivered: ['email'] } });
    const list = await api.call('GET', `/clients/${w.c.id}/inbound?classification=INTERESTED`);
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(1);
  });

  it('keeps unmatched mail without acting on it', async () => {
    const w = await midSequence();
    const { outcome } = await receive(w, message('From: stranger@elsewhere.example\nSubject: Hello\n\nHi there\n'));
    expect(outcome).toEqual({ outcome: 'UNMATCHED' });
    expect((await enrollment(w.e.id)).status).toBe('ACTIVE');
  });
});

describe('bounces', () => {
  const dsn = (status: string, action: string) =>
    message(`From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>
Subject: Delivery Status Notification (Failure)
Content-Type: multipart/report; report-type=delivery-status; boundary="b"

--b
Content-Type: text/plain

Address not found

--b
Content-Type: message/delivery-status

Reporting-MTA: dns; googlemail.com

Final-Recipient: rfc822; jane@prospect.example
Action: ${action}
Status: ${status}
Diagnostic-Code: smtp; 550 5.1.1 user unknown

--b
Content-Type: text/rfc822-headers

Message-ID: ${lastStep1}
Subject: Payroll at Acme

--b--
`);

  it('a hard bounce marks the lead, suppresses the address, ends the sequence and counts toward the rate', async () => {
    const w = await midSequence();
    const { outcome } = await receive(w, dsn('5.1.1', 'failed'));
    expect(outcome).toEqual({ outcome: 'BOUNCE', hard: true });
    expect(await testDb().lead.findUniqueOrThrow({ where: { id: w.lead.id } })).toMatchObject({ status: 'BOUNCED' });
    expect(await enrollment(w.e.id)).toMatchObject({ status: 'BOUNCED' });
    expect(await testDb().sentEmail.findUniqueOrThrow({ where: { id: w.sent.id } })).toMatchObject({ status: 'BOUNCED' });
    expect(await testDb().suppressionEntry.findFirstOrThrow({ where: { clientId: w.c.id } })).toMatchObject({ reason: 'HARD_BOUNCE' });
    expect(await testDb().mailboxDailyStat.findFirstOrThrow({ where: { mailboxId: w.mailbox.id } })).toMatchObject({ bounceCount: 1 });
  });

  it('a delayed (soft) bounce changes nothing', async () => {
    const w = await midSequence();
    const { outcome } = await receive(w, dsn('4.4.7', 'delayed'));
    expect(outcome).toEqual({ outcome: 'BOUNCE', hard: false });
    expect((await enrollment(w.e.id)).status).toBe('ACTIVE');
    expect(await testDb().suppressionEntry.count()).toBe(0);
  });
});

describe('handoff', () => {
  async function interested(opts: { webhook?: boolean } = {}) {
    const w = await midSequence(opts);
    let secret: string | undefined;
    if (opts.webhook) secret = (await api.call('POST', `/clients/${w.c.id}/webhook-secret`)).json().secret;
    const { id } = await receive(w, reply('Yes, interested. Call me.'));
    return { w, id, secret };
  }

  it('posts a signed webhook and emails the sales inbox with Reply-To the prospect', async () => {
    const { w, id, secret } = await interested({ webhook: true });
    expect(secret).toMatch(/^whsec_/);
    expect((await testDb().client.findUniqueOrThrow({ where: { id: w.c.id } })).webhookSecretEnc).not.toContain(secret!);

    expect(await handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' })).toEqual({ delivered: ['webhook', 'email'] });

    const post = deps.webhooks.posts[0]!;
    expect(post.url).toBe('https://crm.client.example/hooks/replies');
    const [, ts, sig] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(post.headers['x-outbound-signature']!)!;
    expect(createHmac('sha256', secret!).update(`${ts}.${post.body}`).digest('hex')).toBe(sig);
    expect(post.headers['x-outbound-event-id']).toBe(id);
    const body = JSON.parse(post.body);
    expect(body).toMatchObject({ id, type: 'reply.interested', lead: { email: 'jane@prospect.example', company: 'Prospect Inc' }, reply: { text: expect.stringContaining('Call me') } });
    expect(body.thread.map((m: { direction: string }) => m.direction)).toEqual(['outbound', 'inbound']);

    const mail = deps.transport.sent[0]!.email;
    expect(mail).toMatchObject({ to: 'sales@client.example', replyTo: 'jane@prospect.example', subject: 'Interested reply: Jane Prospect (Prospect Inc)' });
    expect(await testDb().inboundMessage.findUniqueOrThrow({ where: { id } })).toMatchObject({ handoffStatus: 'DELIVERED', handoffAttempts: 1 });
  });

  it('a retry only re-tries the destination that failed', async () => {
    const { w, id } = await interested({ webhook: true });
    deps.webhooks.status = 500;
    await expect(handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' })).rejects.toThrow(/webhook answered HTTP 500/);
    expect(await testDb().inboundMessage.findUniqueOrThrow({ where: { id } })).toMatchObject({ handoffStatus: 'PENDING', handoffDelivered: ['email'] });

    deps.webhooks.status = 200;
    await handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' });
    expect(deps.transport.sent).toHaveLength(1); // the email was not sent twice
    expect(deps.webhooks.posts).toHaveLength(2);
  });

  it('refuses to post unsigned: a webhook without a secret fails the handoff', async () => {
    const w = await midSequence({ webhook: true });
    const { id } = await receive(w, reply('Interested'));
    await expect(handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' })).rejects.toThrow(/no webhook signing secret/);
    expect(deps.webhooks.posts).toHaveLength(0);
  });

  it('an email failure is retried too', async () => {
    const { w, id } = await interested();
    deps.transport.sendFailures.set('sales@client.example', new SmtpSendError('TRANSIENT', '421 later', 421));
    await expect(handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' })).rejects.toThrow(/email/);
    deps.transport.sendFailures.clear();
    expect(await handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' })).toEqual({ delivered: ['email'] });
  });
});

describe('client activation needs a webhook secret when a webhook is set', () => {
  it('is refused without one and allowed after generating it', async () => {
    const c = await makeClient(testDb(), { forwardingWebhookUrl: 'https://crm.example/hook' });
    expect((await api.call('POST', `/clients/${c.id}/status`, { status: 'ACTIVE' })).json().error.details.missing).toEqual(['webhookSecret']);
    await api.call('POST', `/clients/${c.id}/webhook-secret`);
    expect((await api.call('POST', `/clients/${c.id}/status`, { status: 'ACTIVE' })).statusCode).toBe(200);
  });
});

describe('M7 review fixes', () => {
  it('an out-of-office never resumes a sequence after a human reply, in either order', async () => {
    for (const order of [['human', 'ooo'], ['ooo', 'human']] as const) {
      const w = await midSequence();
      deps.llm.on('classify-reply', (req) =>
        req.messages.at(-1)!.content.includes('vacation')
          ? { classification: 'OUT_OF_OFFICE', confidence: 0.95, reason: 'auto' }
          : { classification: 'INTERESTED', confidence: 0.9, reason: 'call me' },
      );
      // Both arrive in one poll; processing order varies.
      const human = reply('Yes, call me Thursday.');
      const ooo = reply('I am on vacation until next week.', 'Auto-Submitted: auto-replied\n');
      deps.reader.pending.set(w.mailbox.username, [human, ooo]);
      const { stored } = await pollMailbox(tenant(w.c.id), deps, w.mailbox.id);
      expect((await enrollment(w.e.id)).status).toBe('REPLIED'); // halted at storage, before any processing
      const [humanId, oooId] = stored as [string, string];
      for (const id of order[0] === 'human' ? [humanId, oooId] : [oooId, humanId]) await processInbound(tenant(w.c.id), deps, id);
      expect(await enrollment(w.e.id), order.join('→')).toMatchObject({ status: 'REPLIED', nextSendAt: null });
    }
  });

  it('a reply halts the sequence when stored, even if queueing its processing fails; the sweep finishes it', async () => {
    const w = await midSequence();
    deps.reader.pending.set(w.mailbox.username, [reply('Interested!')]);
    const { stored } = await pollMailbox(tenant(w.c.id), deps, w.mailbox.id);
    // No processInbound call: as if the enqueue had thrown.
    expect(await enrollment(w.e.id)).toMatchObject({ status: 'REPLIED', nextSendAt: null });

    deps.jobs.jobs.length = 0;
    deps.clock.now = new Date();
    expect(await sweepInbound(testDb(), deps)).toMatchObject({ requeued: 0 }); // too recent
    await testDb().$executeRaw`UPDATE "InboundMessage" SET "createdAt" = now() - interval '11 minutes' WHERE id = ${stored[0]}::uuid`;
    expect(await sweepInbound(testDb(), deps)).toMatchObject({ requeued: 1 });
    const [job] = deps.jobs.take(QUEUES.inboundProcess);
    expect(job).toEqual({ clientId: w.c.id, inboundMessageId: stored[0] });
    expect(await processInbound(tenant(w.c.id), deps, job!.inboundMessageId)).toMatchObject({ classification: 'INTERESTED', handoff: true });
  });

  it('settles a reply as OTHER and alerts after 24 hours of failed classification', async () => {
    const w = await midSequence();
    deps.reader.pending.set(w.mailbox.username, [reply('Hello?')]);
    const { stored } = await pollMailbox(tenant(w.c.id), deps, w.mailbox.id);
    await testDb().$executeRaw`UPDATE "InboundMessage" SET "createdAt" = now() - interval '25 hours' WHERE id = ${stored[0]}::uuid`;
    deps.clock.now = new Date();
    expect(await sweepInbound(testDb(), deps)).toMatchObject({ gaveUp: 1 });
    expect(await testDb().inboundMessage.findUniqueOrThrow({ where: { id: stored[0] } })).toMatchObject({ classification: 'OTHER' });
    expect(deps.notifier.alerts.map((a) => a.action)).toContain('reply.needs_review');
  });

  it('re-queues a handoff whose job was never queued', async () => {
    const w = await midSequence();
    const { id } = await receive(w, reply('Interested'));
    await testDb().$executeRaw`UPDATE "InboundMessage" SET "processedAt" = now() - interval '6 hours' WHERE id = ${id}::uuid`;
    deps.clock.now = new Date();
    deps.jobs.jobs.length = 0;
    expect(await sweepInbound(testDb(), deps)).toMatchObject({ handoffsRequeued: 1 });
    expect(deps.jobs.take(QUEUES.handoff)).toEqual([{ clientId: w.c.id, inboundMessageId: id }]);
  });

  it('a mailbox resumed after a bounce-rate pause is not re-tripped by the old stats', async () => {
    const w = await midSequence();
    await testDb().mailboxDailyStat.updateMany({ where: { mailboxId: w.mailbox.id }, data: { sentCount: 60, bounceCount: 6 } });
    deps.clock.now = new Date('2026-03-04T10:00:00Z');
    expect((await evaluateBounceRates(testDb(), deps)).paused).toHaveLength(1);
    const resumed = await api.call('POST', `/clients/${w.c.id}/mailboxes/${w.mailbox.id}/status`, { status: 'ACTIVE', reason: 'list cleaned' });
    expect(resumed.json()).toMatchObject({ status: 'ACTIVE' });
    expect((await evaluateBounceRates(testDb(), deps)).paused).toEqual([]);
    expect((await testDb().mailbox.findUniqueOrThrow({ where: { id: w.mailbox.id } })).status).toBe('ACTIVE');
  });

  it('a long message that merely mentions opting out goes to a human', async () => {
    const w = await midSequence();
    const long = `Thanks for reaching out. ${'We are reviewing vendors this quarter and would like to understand pricing. '.repeat(3)}Also please remove me from the newsletter list.`;
    const { outcome } = await receive(w, reply(long));
    expect(outcome).toMatchObject({ classification: 'OTHER' });
    expect(await testDb().suppressionEntry.count({ where: { clientId: w.c.id } })).toBe(0);
    expect(deps.notifier.alerts.map((a) => a.action)).toContain('reply.needs_review');
  });

  it('stops polling a mailbox paused for a rejected login', async () => {
    const w = await midSequence();
    await testDb().mailbox.update({ where: { id: w.mailbox.id }, data: { status: 'PAUSED', pauseReason: 'AUTH_FAILURE' } });
    expect((await listPollableMailboxes(testDb())).map((m) => m.mailboxId)).not.toContain(w.mailbox.id);
  });

  it('sends the handoff email from another mailbox when the receiving one cannot log in', async () => {
    const w = await midSequence();
    const other = await makeMailbox(testDb(), { domainId: w.mailbox.domainId, status: 'ACTIVE' });
    const { id } = await receive(w, reply('Interested'));
    await testDb().mailbox.update({ where: { id: w.mailbox.id }, data: { status: 'PAUSED', pauseReason: 'AUTH_FAILURE' } });
    await handoffReply(tenant(w.c.id), deps, id, { type: 'SYSTEM' });
    expect(deps.transport.sent[0]!.email.from.address).toBe(other.email);
  });
});

describe('bounce-rate circuit breaker', () => {
  async function mailboxWithStats(sent: number, bounced: number) {
    const w = await midSequence();
    await testDb().mailboxDailyStat.updateMany({ where: { mailboxId: w.mailbox.id }, data: { sentCount: sent, bounceCount: bounced } });
    return w;
  }

  it('does not trip below the minimum sample, however bad the rate (M7 acceptance)', async () => {
    const w = await mailboxWithStats(40, 10);
    expect((await evaluateBounceRates(testDb(), deps)).paused).toEqual([]);
    expect((await testDb().mailbox.findUniqueOrThrow({ where: { id: w.mailbox.id } })).status).toBe('ACTIVE');
  });

  it('trips above 4% with enough sends, and not at exactly 4%', async () => {
    const ok = await mailboxWithStats(100, 4);
    const bad = await mailboxWithStats(60, 3);
    const result = await evaluateBounceRates(testDb(), deps);
    expect(result.paused.map((p) => p.mailboxId)).toEqual([bad.mailbox.id]);
    expect((await testDb().mailbox.findUniqueOrThrow({ where: { id: bad.mailbox.id } })).pauseReason).toBe('BOUNCE_RATE');
    expect((await testDb().mailbox.findUniqueOrThrow({ where: { id: ok.mailbox.id } })).status).toBe('ACTIVE');
    expect(deps.notifier.alerts).toMatchObject([{ severity: 'critical', action: 'mailbox.paused' }]);
  });

  it('only counts the last 7 days', async () => {
    const w = await midSequence();
    await testDb().mailboxDailyStat.updateMany({ where: { mailboxId: w.mailbox.id }, data: { sentCount: 60, bounceCount: 10, day: new Date('2026-02-01') } });
    expect((await evaluateBounceRates(testDb(), deps)).paused).toEqual([]);
  });
});
