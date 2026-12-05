import { createHmac, randomUUID } from 'node:crypto';
import type { OutboundEmail } from '../../adapters/smtp/types.js';
import type { WebhookPoster } from '../../adapters/web/types.js';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import { NotFoundError, PreconditionError } from '../../lib/errors.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { openWebhookSecret } from '../clients/webhook.js';
import { openCredentials } from '../infra/mailboxes.js';

export const SIGNATURE_HEADER = 'x-outbound-signature';
export const EVENT_ID_HEADER = 'x-outbound-event-id';

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, the scheme receivers verify. */
export function signWebhook(secret: string, body: string, timestamp: number): string {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

export class HandoffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandoffError';
  }
}

type HandoffDeps = Pick<Deps, 'transport' | 'box' | 'now'> & { webhooks: WebhookPoster };

/**
 * Delivers an INTERESTED reply to the client: a signed JSON webhook and/or an
 * email to their sales inbox (sent from the mailbox that received the reply, with
 * Reply-To set to the prospect). Each destination is recorded as it succeeds, so
 * a retry only re-tries the ones that failed. The event id (the inbound message
 * id) is in the payload and a header, so receivers can de-duplicate.
 * Throws HandoffError on failure; the queue retries.
 */
export async function handoffReply(t: Tenant, deps: HandoffDeps, inboundId: string, actor: Actor): Promise<{ delivered: string[] }> {
  const msg = await t.db.inboundMessage.findUnique({
    where: { id: inboundId },
    include: {
      mailbox: true,
      lead: true,
      enrollment: { include: { campaign: { select: { id: true, name: true } } } },
    },
  });
  if (!msg) throw new NotFoundError('Inbound message');
  if (msg.handoffStatus === 'DELIVERED') return { delivered: msg.handoffDelivered };
  if (msg.handoffStatus === 'NOT_REQUIRED') throw new PreconditionError('This reply is not marked for handoff');
  if (!msg.lead || !msg.enrollment) throw new PreconditionError('The reply is not matched to a lead');
  const client = await t.db.client.findFirstOrThrow();

  const targets = [...(client.forwardingWebhookUrl ? ['webhook'] : []), ...(client.forwardingEmail ? ['email'] : [])];
  if (targets.length === 0) throw new PreconditionError('The client has no forwarding email or webhook');

  const thread = await buildThread(t, msg.enrollmentId!);
  const lead = msg.lead;
  const payload = {
    id: msg.id,
    type: 'reply.interested',
    occurredAt: msg.receivedAt.toISOString(),
    client: { id: client.id, name: client.name },
    campaign: msg.enrollment.campaign,
    lead: {
      email: lead.email,
      firstName: lead.firstName,
      lastName: lead.lastName,
      title: lead.title,
      company: lead.companyName,
      companyDomain: lead.companyDomain,
      linkedinUrl: lead.linkedinUrl,
    },
    classification: { label: msg.classification, confidence: msg.classificationScore },
    reply: { from: msg.fromEmail, subject: msg.subject, text: msg.bodyText },
    thread,
  };

  const delivered = new Set(msg.handoffDelivered);
  const errors: string[] = [];

  if (targets.includes('webhook') && !delivered.has('webhook')) {
    try {
      const secret = client.webhookSecretEnc ? openWebhookSecret(deps, client.webhookSecretEnc) : null;
      if (!secret) throw new HandoffError('no webhook signing secret: generate one with POST /clients/:clientId/webhook-secret');
      const body = JSON.stringify(payload);
      const ts = Math.floor(deps.now().getTime() / 1000);
      const res = await deps.webhooks.postJson(client.forwardingWebhookUrl!, body, {
        [SIGNATURE_HEADER]: signWebhook(secret, body, ts),
        [EVENT_ID_HEADER]: msg.id,
      });
      if (res.status < 200 || res.status >= 300) throw new HandoffError(`webhook answered HTTP ${res.status}`);
      delivered.add('webhook');
    } catch (err) {
      errors.push(`webhook: ${(err as Error).message}`);
    }
  }

  if (targets.includes('email') && !delivered.has('email')) {
    try {
      // The receiving mailbox, unless it cannot send (bad login, retired): then any active one.
      const canSend = msg.mailbox.status !== 'RETIRED' && msg.mailbox.pauseReason !== 'AUTH_FAILURE';
      const sender = canSend ? msg.mailbox : await t.db.mailbox.findFirst({ where: { status: 'ACTIVE' }, orderBy: { lastSentAt: 'asc' } });
      if (!sender) throw new HandoffError('no mailbox of this client can send the handoff email');
      const creds = openCredentials(deps, sender);
      const name = [lead.firstName, lead.lastName].filter(Boolean).join(' ') || lead.email;
      const email: OutboundEmail = {
        from: { name: sender.displayName, address: sender.email },
        to: client.forwardingEmail!,
        replyTo: lead.email,
        subject: `Interested reply: ${name}${lead.companyName ? ` (${lead.companyName})` : ''}`,
        text: renderEmail(payload),
        messageId: `<handoff-${randomUUID()}@${sender.email.split('@')[1]}>`,
      };
      await deps.transport.send(
        { host: sender.smtpHost, port: sender.smtpPort, secure: sender.smtpSecure, username: sender.username, password: creds.smtpPassword },
        email,
      );
      delivered.add('email');
    } catch (err) {
      errors.push(`email: ${(err as Error).message}`);
    }
  }

  const done = targets.every((x) => delivered.has(x));
  await inTenantTx(t, async ({ db }) => {
    await db.inboundMessage.update({
      where: { id: inboundId },
      data: {
        handoffDelivered: [...delivered],
        handoffAttempts: { increment: 1 },
        ...(done ? { handoffStatus: 'DELIVERED', handoffAt: deps.now() } : {}),
      },
    });
    if (done) await recordAudit(db, { actor, action: 'reply.handed_off', entityType: 'InboundMessage', entityId: inboundId, metadata: { delivered: [...delivered] } });
  });
  if (!done) throw new HandoffError(errors.join('; '));
  return { delivered: [...delivered] };
}

/** Marks a handoff that exhausted its retries, so the operator sees it. */
export async function markHandoffFailed(t: Tenant, inboundId: string, reason: string, actor: Actor): Promise<void> {
  await inTenantTx(t, async ({ db }) => {
    await db.inboundMessage.updateMany({ where: { id: inboundId, handoffStatus: 'PENDING' }, data: { handoffStatus: 'FAILED' } });
    await recordAudit(db, { actor, action: 'reply.handoff_failed', entityType: 'InboundMessage', entityId: inboundId, reason: reason.slice(0, 500) });
  });
}

async function buildThread(t: Tenant, enrollmentId: string) {
  const [sent, received] = await Promise.all([
    t.db.sentEmail.findMany({ where: { enrollmentId, status: { in: ['SENT', 'BOUNCED'] } }, orderBy: { stepNumber: 'asc' } }),
    t.db.inboundMessage.findMany({ where: { enrollmentId, type: { in: ['REPLY', 'AUTO_REPLY'] } }, orderBy: { receivedAt: 'asc' } }),
  ]);
  return [
    ...sent.map((s) => ({ direction: 'outbound' as const, at: (s.sentAt ?? s.claimedAt).toISOString(), from: s.fromEmail, to: s.toEmail, subject: s.subject, text: s.bodyText })),
    ...received.map((r) => ({ direction: 'inbound' as const, at: r.receivedAt.toISOString(), from: r.fromEmail, to: null, subject: r.subject, text: r.bodyText })),
  ].sort((a, b) => a.at.localeCompare(b.at));
}

function renderEmail(p: {
  id: string;
  lead: Record<string, string | null>;
  campaign: { name: string };
  reply: { text: string | null };
  thread: Array<{ direction: string; at: string; from: string; subject: string | null; text: string | null }>;
}): string {
  const l = p.lead;
  const who = [l.firstName, l.lastName].filter(Boolean).join(' ');
  return [
    `${who || l.email} replied and looks interested.`,
    '',
    `Email: ${l.email}`,
    ...(l.title ? [`Title: ${l.title}`] : []),
    ...(l.company ? [`Company: ${l.company}${l.companyDomain ? ` (${l.companyDomain})` : ''}`] : []),
    ...(l.linkedinUrl ? [`LinkedIn: ${l.linkedinUrl}`] : []),
    `Campaign: ${p.campaign.name}`,
    '',
    'Reply to this email to answer them directly.',
    '',
    '--- Their reply ---',
    p.reply.text ?? '',
    '',
    '--- Full thread ---',
    ...p.thread.flatMap((m) => [`[${m.at}] ${m.direction === 'outbound' ? 'We' : 'They'} (${m.from}): ${m.subject ?? ''}`, m.text ?? '', '']),
    `Handoff id: ${p.id}`,
  ].join('\n');
}
