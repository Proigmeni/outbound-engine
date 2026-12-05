import { randomUUID } from 'node:crypto';
import type { OperatorAlert } from '../../adapters/notifier/types.js';
import { SmtpSendError, type OutboundEmail } from '../../adapters/smtp/types.js';
import { inTenantTx, type Tenant, type TenantTx } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import { addSendDays, localDay } from '../../lib/zoned.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { senderPersonaSchema } from '../clients/schemas.js';
import { openCredentials, pauseMailbox } from '../infra/mailboxes.js';
import { addSuppressions, isSuppressed } from '../suppression/index.js';
import { releaseReservation } from './release.js';

export interface SendJob {
  enrollmentId: string;
  stepNumber: number;
  mailboxId: string;
}

export type SendResult =
  | { outcome: 'SENT'; messageId: string }
  /** Nothing to do: already handled, or the reservation is gone. */
  | { outcome: 'SKIPPED'; reason: string }
  /** A pre-send check failed; the slot was released (or the enrollment ended). */
  | { outcome: 'ABORTED'; reason: string }
  /** Transient failure; the caller should let the queue retry. */
  | { outcome: 'RETRY'; error: string }
  /** Permanent failure, already recorded. */
  | { outcome: 'FAILED'; kind: string; error: string }
  /** The server may have accepted the message; the reconciler decides. */
  | { outcome: 'UNCERTAIN'; error: string };

const SENDER: Actor = { type: 'SYSTEM', id: 'sender' };

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

async function load(db: TenantTx, enrollmentId: string) {
  return db.campaignEnrollment.findUnique({
    where: { id: enrollmentId },
    include: {
      lead: true,
      campaign: { include: { steps: { orderBy: { stepNumber: 'asc' } } } },
      mailbox: { include: { domain: true } },
    },
  });
}

/**
 * Sends one step of one enrollment. The protocol (ARCHITECTURE.md § Sending):
 *   1. claim, in one transaction: re-check everything, read the approved draft,
 *      write the SentEmail row as SENDING with our Message-ID. The unique
 *      (enrollmentId, stepNumber) row is what prevents a double send;
 *   2. SMTP, outside any transaction;
 *   3. record the result.
 * A claim that finds a SENDING row (a crash mid-send) marks it UNCERTAIN and stops.
 */
export async function sendStep(
  t: Tenant,
  deps: Pick<Deps, 'transport' | 'box' | 'now' | 'notifier'>,
  job: SendJob,
  opts: { finalAttempt: boolean },
): Promise<SendResult> {
  const claim = await claimSend(t, deps, job);
  if (claim.kind !== 'claimed') return claim.result;
  const { email, sentEmailId, e } = claim;

  const creds = openCredentials(deps, e.mailbox!);
  try {
    const { response } = await deps.transport.send(
      { host: e.mailbox!.smtpHost, port: e.mailbox!.smtpPort, secure: e.mailbox!.smtpSecure, username: e.mailbox!.username, password: creds.smtpPassword },
      email,
    );
    await recordSuccess(t, deps.now(), e, job.stepNumber, sentEmailId, email.messageId, response);
    return { outcome: 'SENT', messageId: email.messageId };
  } catch (err) {
    const smtp = err instanceof SmtpSendError ? err : new SmtpSendError('UNCERTAIN', (err as Error).message);
    return recordFailure(t, deps, e, job, sentEmailId, smtp, opts.finalAttempt);
  }
}

type Claim =
  | { kind: 'claimed'; email: OutboundEmail; sentEmailId: string; e: Loaded }
  | { kind: 'done'; result: SendResult };

async function claimSend(t: Tenant, deps: Pick<Deps, 'now'>, job: SendJob): Promise<Claim> {
  const now = deps.now();
  return inTenantTx(t, async (tx): Promise<Claim> => {
    const { db } = tx;
    const e = await load(db, job.enrollmentId);
    if (!e) return { kind: 'done', result: { outcome: 'SKIPPED', reason: 'enrollment not found' } };
    const client = await db.client.findFirstOrThrow({ select: { status: true, timezone: true, senderPersona: true } });

    const existing = await db.sentEmail.findUnique({ where: { enrollmentId_stepNumber: { enrollmentId: e.id, stepNumber: job.stepNumber } } });
    if (existing?.status === 'SENDING') {
      // A previous attempt died between claiming and recording the result: it may have sent.
      await db.sentEmail.update({ where: { id: existing.id }, data: { status: 'UNCERTAIN', errorMessage: 'worker stopped mid-send' } });
      await db.campaignEnrollment.updateMany({ where: { id: e.id }, data: { reservedAt: null } });
      return { kind: 'done', result: { outcome: 'UNCERTAIN', error: 'previous attempt stopped mid-send' } };
    }
    if (existing && existing.status !== 'FAILED') {
      return { kind: 'done', result: { outcome: 'SKIPPED', reason: `step already ${existing.status}` } };
    }
    if (!existing && !e.reservedAt) return { kind: 'done', result: { outcome: 'SKIPPED', reason: 'reservation was released' } };

    const abort = async (reason: string, end?: 'CANCELLED') => {
      if (end) {
        await db.campaignEnrollment.updateMany({ where: { id: e.id }, data: { status: end, statusReason: reason, reservedAt: null, nextSendAt: null } });
        await db.mailboxDailyStat.updateMany({
          where: { mailboxId: job.mailboxId, day: localDay(now, client.timezone), sentCount: { gt: 0 } },
          data: { sentCount: { decrement: 1 } },
        });
      } else {
        await releaseReservation(db, e, job.mailboxId, client.timezone, now);
      }
      return { kind: 'done' as const, result: { outcome: 'ABORTED' as const, reason } };
    };

    if (e.status !== 'ACTIVE' || e.nextStep !== job.stepNumber) return { kind: 'done', result: { outcome: 'SKIPPED', reason: `enrollment is ${e.status} at step ${e.nextStep}` } };
    if (client.status !== 'ACTIVE') return abort(`client is ${client.status}`);
    if (e.campaign.status !== 'ACTIVE') return abort(`campaign is ${e.campaign.status}`);
    if (['BOUNCED', 'DO_NOT_CONTACT', 'SUPPRESSED'].includes(e.lead.status)) return abort(`lead is ${e.lead.status}`, 'CANCELLED');
    if ((await isSuppressed(tx, e.lead.email)).suppressed) return abort('lead is on the suppression list', 'CANCELLED');
    if (!e.mailbox || e.mailboxId !== job.mailboxId) return abort('mailbox pin changed');
    if (e.mailbox.status !== 'ACTIVE' || e.mailbox.domain.status !== 'ACTIVE') return abort(`mailbox is ${e.mailbox.status}, domain ${e.mailbox.domain.status}`);

    // Read the draft inside the claim, so an operator edit cannot race the send.
    const draft = await db.emailDraft.findUnique({ where: { enrollmentId_stepNumber: { enrollmentId: e.id, stepNumber: job.stepNumber } } });
    if (draft?.status !== 'APPROVED') return abort(`step ${job.stepNumber} draft is not approved`);

    const previous = await db.sentEmail.findMany({
      where: { enrollmentId: e.id, stepNumber: { lt: job.stepNumber }, status: 'SENT' },
      orderBy: { stepNumber: 'asc' },
      select: { messageId: true, subject: true, stepNumber: true },
    });
    if (job.stepNumber > 1 && previous.at(-1)?.stepNumber !== job.stepNumber - 1) return abort('previous step has not been sent');

    const persona = senderPersonaSchema.parse(client.senderPersona);
    const subject = job.stepNumber === 1 ? draft.subject! : `Re: ${previous[0]!.subject.replace(/^re:\s*/i, '')}`;
    const domain = e.mailbox.email.split('@')[1]!;
    const email: OutboundEmail = {
      from: { name: e.mailbox.displayName, address: e.mailbox.email },
      to: e.lead.email,
      subject,
      text: persona.signature ? `${draft.bodyText}\n\n${persona.signature}` : draft.bodyText,
      // Never reuse a Message-ID across mailboxes; reuse it only when retrying from the same one.
      messageId: existing && existing.mailboxId === e.mailbox.id ? existing.messageId : `<${randomUUID()}@${domain}>`,
      ...(previous.length > 0 ? { inReplyTo: previous.at(-1)!.messageId, references: previous.map((p) => p.messageId) } : {}),
    };

    const row = {
      mailboxId: e.mailbox.id,
      draftId: draft.id,
      status: 'SENDING' as const,
      messageId: email.messageId,
      inReplyTo: email.inReplyTo ?? null,
      references: email.references ?? [],
      fromEmail: email.from.address,
      toEmail: email.to,
      subject: email.subject,
      bodyText: email.text,
      claimedAt: now,
      errorCode: null,
      errorMessage: null,
    };
    const sent = existing
      ? await db.sentEmail.update({ where: { id: existing.id }, data: { ...row, attempts: { increment: 1 } } })
      : await db.sentEmail.create({
          data: { ...row, clientId: t.clientId, enrollmentId: e.id, leadId: e.leadId, stepNumber: job.stepNumber, attempts: 1 },
        });
    // In flight: neither reserved nor due, so the tick cannot pick it up again while the
    // send, its retries or the reconciler decide the outcome.
    await db.campaignEnrollment.updateMany({ where: { id: e.id }, data: { reservedAt: null, nextSendAt: null } });
    return { kind: 'claimed', email, sentEmailId: sent.id, e };
  });
}

async function recordSuccess(t: Tenant, now: Date, e: Loaded, stepNumber: number, sentEmailId: string, messageId: string, response: string) {
  await inTenantTx(t, async ({ db }) => {
    await db.sentEmail.update({ where: { id: sentEmailId }, data: { status: 'SENT', sentAt: now, smtpResponse: response.slice(0, 500) } });
    await db.emailDraft.updateMany({ where: { enrollmentId: e.id, stepNumber }, data: { status: 'SENT' } });
    const next = e.campaign.steps.find((s) => s.stepNumber === stepNumber + 1);
    await db.campaignEnrollment.update({
      where: { id: e.id },
      data: { lastSentAt: now, nextStep: stepNumber + 1, ...(stepNumber === 1 ? { rootMessageId: messageId } : {}) },
    });
    // Only an enrollment still ACTIVE moves on: a reply processed while this send was
    // in flight has set it REPLIED, and that must stand.
    await db.campaignEnrollment.updateMany({
      where: { id: e.id, status: 'ACTIVE' },
      data: next ? { nextSendAt: addSendDays(now, next.delayDays, e.campaign) } : { status: 'COMPLETED', nextSendAt: null, statusReason: 'sequence finished' },
    });
    await db.mailbox.update({ where: { id: e.mailboxId! }, data: { lastSentAt: now } });
  });
}

async function recordFailure(
  t: Tenant,
  deps: Pick<Deps, 'now' | 'notifier'>,
  e: Loaded,
  job: SendJob,
  sentEmailId: string,
  err: SmtpSendError,
  finalAttempt: boolean,
): Promise<SendResult> {
  const now = deps.now();
  const detail = `${err.responseCode ?? ''} ${err.message}`.trim().slice(0, 500);
  let alert: OperatorAlert | undefined;

  const result = await inTenantTx(t, async (tx): Promise<SendResult> => {
    const { db } = tx;
    const client = await db.client.findFirstOrThrow({ select: { timezone: true } });
    const markFailed = (status: 'FAILED' | 'BOUNCED' | 'UNCERTAIN') =>
      db.sentEmail.update({
        where: { id: sentEmailId },
        data: { status, errorCode: err.kind, errorMessage: detail, ...(err.response ? { smtpResponse: err.response.slice(0, 500) } : {}), ...(status === 'BOUNCED' ? { bouncedAt: now } : {}) },
      });

    switch (err.kind) {
      case 'TRANSIENT':
        await markFailed('FAILED');
        if (!finalAttempt) return { outcome: 'RETRY', error: detail };
        await releaseReservation(db, e, job.mailboxId, client.timezone, now);
        return { outcome: 'FAILED', kind: err.kind, error: detail };

      case 'RECIPIENT_REJECTED':
        await markFailed('BOUNCED');
        await db.campaignEnrollment.update({ where: { id: e.id }, data: { status: 'BOUNCED', statusReason: detail, nextSendAt: null, reservedAt: null } });
        await db.lead.update({ where: { id: e.leadId }, data: { status: 'BOUNCED', statusReason: detail } });
        await addSuppressions(tx, [{ type: 'EMAIL', value: e.lead.email }], { reason: 'HARD_BOUNCE', sourceLeadId: e.leadId }, SENDER);
        await db.mailboxDailyStat.updateMany({ where: { mailboxId: job.mailboxId, day: localDay(now, client.timezone) }, data: { bounceCount: { increment: 1 } } });
        return { outcome: 'FAILED', kind: err.kind, error: detail };

      case 'SENDER_REFUSED':
      case 'AUTH': {
        await markFailed('FAILED');
        const reason = err.kind === 'AUTH' ? 'AUTH_FAILURE' : 'SENDER_REFUSED';
        if (err.kind === 'AUTH') await db.mailbox.update({ where: { id: job.mailboxId }, data: { authFailures: { increment: 1 } } });
        await pauseMailbox(tx, job.mailboxId, reason, SENDER, detail, now);
        // A refusal may be about this message (content or policy), so it stays with this
        // mailbox and waits (HELD) for the operator; a login failure is the mailbox's own problem.
        await releaseReservation(db, e, job.mailboxId, client.timezone, now, { keepPin: err.kind === 'SENDER_REFUSED' });
        alert = {
          severity: 'critical',
          action: 'mailbox.paused',
          clientId: t.clientId,
          title: `Mailbox ${e.mailbox!.email} paused: ${err.kind === 'AUTH' ? 'login rejected' : 'the server refused to send'}`,
          detail,
        };
        return { outcome: 'FAILED', kind: err.kind, error: detail };
      }

      default:
        await markFailed('UNCERTAIN');
        await recordAudit(db, { actor: SENDER, action: 'email.uncertain', entityType: 'SentEmail', entityId: sentEmailId, reason: detail });
        return { outcome: 'UNCERTAIN', error: detail };
    }
  });

  if (alert) await deps.notifier.notify(alert).catch(() => undefined);
  return result;
}
