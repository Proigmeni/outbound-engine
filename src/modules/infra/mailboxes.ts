import { ImapAuthError } from '../../adapters/imap/types.js';
import { SmtpSendError } from '../../adapters/smtp/types.js';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import type { Mailbox, Prisma } from '../../generated/prisma/client.js';
import { NotFoundError, PreconditionError, ValidationError } from '../../lib/errors.js';
import { assertTransition, type Transitions } from '../../lib/state-machine.js';
import { changedFields, recordAudit, type Actor } from '../audit/index.js';
import { toMailboxDto, type MailboxDto } from './dto.js';
import type { AddMailboxInput, InfraStatusInput, RotateCredentialsInput, UpdateMailboxInput } from './schemas.js';

type InfraStatus = 'PENDING' | 'WARMING' | 'ACTIVE' | 'PAUSED' | 'RETIRED';
type PauseReason = 'BOUNCE_RATE' | 'AUTH_FAILURE' | 'DNS_FAILURE' | 'SENDER_REFUSED' | 'MANUAL';

export const WARMUP_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export const MAILBOX_TRANSITIONS: Transitions<InfraStatus> = {
  PENDING: ['WARMING', 'ACTIVE', 'RETIRED'],
  WARMING: ['ACTIVE', 'PAUSED', 'RETIRED'],
  ACTIVE: ['PAUSED', 'RETIRED'],
  PAUSED: ['WARMING', 'ACTIVE', 'RETIRED'],
  RETIRED: [],
};

const GOOGLE = { smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpSecure: true, imapHost: 'imap.gmail.com', imapPort: 993 };

export interface MailboxCredentials {
  smtpPassword: string;
  imapPassword: string;
}

/** Decrypts a mailbox's credentials. Call only at the point of use; never log the result. */
export function openCredentials(deps: Pick<Deps, 'box'>, m: Pick<Mailbox, 'credCiphertext' | 'credIv' | 'credAuthTag' | 'credKeyVersion'>): MailboxCredentials {
  return deps.box.open<MailboxCredentials>({ ciphertext: m.credCiphertext, iv: m.credIv, authTag: m.credAuthTag, keyVersion: m.credKeyVersion });
}

function sealCredentials(deps: Pick<Deps, 'box'>, creds: MailboxCredentials) {
  const sealed = deps.box.seal(creds);
  return { credCiphertext: sealed.ciphertext, credIv: sealed.iv, credAuthTag: sealed.authTag, credKeyVersion: sealed.keyVersion };
}

/** Logs in over SMTP and IMAP. Throws a 400 listing what failed; never echoes a password. */
async function verifyLogins(
  deps: Pick<Deps, 'transport' | 'reader'>,
  conn: { smtpHost: string; smtpPort: number; smtpSecure: boolean; imapHost: string; imapPort: number; username: string },
  creds: MailboxCredentials,
): Promise<void> {
  const [smtp, imap] = await Promise.allSettled([
    deps.transport.verify({ host: conn.smtpHost, port: conn.smtpPort, secure: conn.smtpSecure, username: conn.username, password: creds.smtpPassword }),
    deps.reader.verify({ host: conn.imapHost, port: conn.imapPort, username: conn.username, password: creds.imapPassword }),
  ]);
  const issues = [
    ...(smtp.status === 'rejected' ? [{ path: 'smtp', message: describeLoginFailure('SMTP', smtp.reason) }] : []),
    ...(imap.status === 'rejected' ? [{ path: 'imap', message: describeLoginFailure('IMAP', imap.reason) }] : []),
  ];
  if (issues.length > 0) throw new ValidationError('Mailbox login failed', { issues });
}

function describeLoginFailure(proto: string, err: unknown): string {
  const auth = (err instanceof SmtpSendError && err.kind === 'AUTH') || err instanceof ImapAuthError;
  return auth
    ? `${proto} login rejected: check the username and app password (2-step verification must be on to create one)`
    : `${proto} connection failed: ${(err as Error).message}`;
}

export async function addMailbox(
  t: Tenant,
  deps: Pick<Deps, 'box' | 'transport' | 'reader'>,
  domainId: string,
  input: AddMailboxInput,
  actor: Actor,
): Promise<MailboxDto> {
  if (input.provider === 'MICROSOFT_365') {
    throw new PreconditionError(
      'Microsoft 365 mailboxes are not supported in v1: Exchange Online no longer accepts app passwords for IMAP, and SMTP basic auth is being switched off. They need OAuth.',
    );
  }
  if (input.provider === 'OTHER') {
    // The DNS gate only recognises Google Workspace records, so such a domain could never activate.
    throw new PreconditionError('Only Google Workspace mailboxes are supported in v1');
  }

  const domain = await t.db.domain.findUnique({ where: { id: domainId } });
  if (!domain) throw new NotFoundError('Domain');
  if (domain.status === 'RETIRED') throw new PreconditionError('Cannot add mailboxes to a retired domain');

  const email = `${input.localPart}@${domain.name}`;
  const google = input.provider === 'GOOGLE_WORKSPACE';
  const conn = {
    smtpHost: input.smtpHost ?? GOOGLE.smtpHost,
    smtpPort: input.smtpPort ?? GOOGLE.smtpPort,
    smtpSecure: input.smtpSecure ?? (input.smtpPort ? input.smtpPort === 465 : GOOGLE.smtpSecure),
    imapHost: input.imapHost ?? GOOGLE.imapHost,
    imapPort: input.imapPort ?? GOOGLE.imapPort,
    username: input.username ?? email,
  };
  // Google shows app passwords in groups of four with spaces; the spaces are not part of it.
  const clean = (p: string) => (google ? p.replace(/\s+/g, '') : p);
  const creds = { smtpPassword: clean(input.smtpPassword), imapPassword: clean(input.imapPassword ?? input.smtpPassword) };

  await verifyLogins(deps, conn, creds);

  return inTenantTx(t, async ({ db, clientId }) => {
    const mailbox = await db.mailbox.create({
      data: {
        clientId,
        domainId,
        email,
        displayName: input.displayName,
        provider: input.provider,
        ...conn,
        ...sealCredentials(deps, creds),
        dailyQuota: input.dailyQuota,
        status: 'PENDING',
      },
    });
    await recordAudit(db, {
      actor,
      action: 'mailbox.added',
      entityType: 'Mailbox',
      entityId: mailbox.id,
      after: { email, provider: mailbox.provider, dailyQuota: mailbox.dailyQuota, domainId },
    });
    return toMailboxDto(mailbox);
  });
}

export async function updateMailbox(t: Tenant, mailboxId: string, input: UpdateMailboxInput, actor: Actor): Promise<MailboxDto> {
  return inTenantTx(t, async ({ db }) => {
    const before = await db.mailbox.findUnique({ where: { id: mailboxId } });
    if (!before) throw new NotFoundError('Mailbox');
    if (before.status === 'RETIRED') throw new PreconditionError('A retired mailbox cannot be edited');
    const after = await db.mailbox.update({ where: { id: mailboxId }, data: input });
    const diff = changedFields(before, after, Object.keys(input));
    if (Object.keys(diff.after).length > 0) {
      await recordAudit(db, { actor, action: 'mailbox.updated', entityType: 'Mailbox', entityId: mailboxId, ...diff });
    }
    return toMailboxDto(after);
  });
}

/** Replaces the app password(s) after verifying them. Does not resume a paused mailbox. */
export async function rotateMailboxCredentials(
  t: Tenant,
  deps: Pick<Deps, 'box' | 'transport' | 'reader'>,
  mailboxId: string,
  input: RotateCredentialsInput,
  actor: Actor,
): Promise<MailboxDto> {
  const mailbox = await t.db.mailbox.findUnique({ where: { id: mailboxId } });
  if (!mailbox) throw new NotFoundError('Mailbox');
  if (mailbox.status === 'RETIRED') throw new PreconditionError('A retired mailbox cannot be edited');

  const clean = (p: string) => (mailbox.provider === 'GOOGLE_WORKSPACE' ? p.replace(/\s+/g, '') : p);
  const creds = { smtpPassword: clean(input.smtpPassword), imapPassword: clean(input.imapPassword ?? input.smtpPassword) };
  await verifyLogins(deps, mailbox, creds);

  return inTenantTx(t, async ({ db }) => {
    const updated = await db.mailbox.update({
      where: { id: mailboxId },
      data: { ...sealCredentials(deps, creds), authFailures: 0 },
    });
    await recordAudit(db, { actor, action: 'mailbox.credentials_rotated', entityType: 'Mailbox', entityId: mailboxId });
    return toMailboxDto(updated);
  });
}

/**
 * Operator lifecycle control.
 *   ACTIVE from PENDING: needs an ACTIVE domain; MANAGED mailboxes start a
 *     14-day warmup (WARMING), BYO mailboxes go straight to ACTIVE.
 *   ACTIVE from WARMING: only once warmup has ended (normally done by the
 *     warmup-promotion job).
 *   ACTIVE from PAUSED: back to WARMING if warmup has not ended; a mailbox paused
 *     for AUTH_FAILURE must log in again first.
 */
export async function setMailboxStatus(
  t: Tenant,
  deps: Pick<Deps, 'box' | 'transport' | 'reader' | 'infraProviders' | 'now'>,
  mailboxId: string,
  input: InfraStatusInput,
  actor: Actor,
): Promise<MailboxDto> {
  const mailbox = await t.db.mailbox.findUnique({ where: { id: mailboxId }, include: { domain: true } });
  if (!mailbox) throw new NotFoundError('Mailbox');
  const now = deps.now();

  let data: Prisma.MailboxUncheckedUpdateInput;
  if (input.status === 'ACTIVE') {
    if (mailbox.status === 'ACTIVE' || mailbox.status === 'RETIRED') {
      assertTransition('Mailbox', MAILBOX_TRANSITIONS, mailbox.status, 'ACTIVE');
      return toMailboxDto(mailbox);
    }
    if (mailbox.domain.status !== 'ACTIVE') {
      throw new PreconditionError('The mailbox’s domain must be ACTIVE (DNS verified) first', { domainStatus: mailbox.domain.status });
    }
    if (mailbox.status === 'PAUSED' && mailbox.pauseReason === 'AUTH_FAILURE') {
      await verifyLogins(deps, mailbox, openCredentials(deps, mailbox));
    }
    data = activationUpdate(mailbox, mailbox.domain.ownershipType, now);
  } else if (input.status === 'PAUSED') {
    assertTransition('Mailbox', MAILBOX_TRANSITIONS, mailbox.status, 'PAUSED');
    if (mailbox.status === 'PAUSED') return toMailboxDto(mailbox);
    data = { status: 'PAUSED', pauseReason: 'MANUAL', pausedAt: now };
  } else {
    assertTransition('Mailbox', MAILBOX_TRANSITIONS, mailbox.status, 'RETIRED');
    if (mailbox.status === 'RETIRED') return toMailboxDto(mailbox);
    if (mailbox.domain.ownershipType === 'MANAGED') {
      await deps.infraProviders.get(mailbox.domain.infraProvider)?.retireMailbox(mailbox.email);
    }
    data = { status: 'RETIRED' };
  }

  return inTenantTx(t, async ({ db }) => {
    const updated = await db.mailbox.update({ where: { id: mailboxId }, data });
    await recordAudit(db, {
      actor,
      action: 'mailbox.status_changed',
      entityType: 'Mailbox',
      entityId: mailboxId,
      reason: input.reason,
      before: { status: mailbox.status, pauseReason: mailbox.pauseReason },
      after: { status: updated.status, warmupEndsAt: updated.warmupEndsAt },
    });
    return toMailboxDto(updated);
  });
}

function activationUpdate(
  m: Pick<Mailbox, 'status' | 'warmupStartedAt' | 'warmupEndsAt'>,
  ownership: 'MANAGED' | 'BYO',
  now: Date,
): Prisma.MailboxUncheckedUpdateInput {
  const resume = { pauseReason: null, pausedAt: null };
  if (m.status === 'WARMING') {
    if (!m.warmupEndsAt || m.warmupEndsAt > now) {
      throw new PreconditionError('Warmup has not finished', { warmupEndsAt: m.warmupEndsAt });
    }
    return { status: 'ACTIVE', activatedAt: now };
  }
  if (m.status === 'PENDING') {
    if (ownership === 'BYO') return { status: 'ACTIVE', activatedAt: now };
    return { status: 'WARMING', warmupStartedAt: now, warmupEndsAt: new Date(now.getTime() + WARMUP_DAYS * DAY_MS) };
  }
  // PAUSED: resume where it left off.
  if (m.warmupEndsAt && m.warmupEndsAt > now) return { status: 'WARMING', ...resume };
  return { status: 'ACTIVE', activatedAt: now, ...resume };
}

/**
 * System pause used by circuit breakers (bounce rate, auth failures, DNS). The
 * caller notifies the operator after the transaction commits.
 */
export async function pauseMailbox(t: Tenant, mailboxId: string, reason: PauseReason, actor: Actor, detail: string, now: Date): Promise<boolean> {
  return inTenantTx(t, async ({ db }) => {
    const res = await db.mailbox.updateMany({
      where: { id: mailboxId, status: { in: ['WARMING', 'ACTIVE'] } },
      data: { status: 'PAUSED', pauseReason: reason, pausedAt: now },
    });
    if (res.count === 0) return false;
    await recordAudit(db, {
      actor,
      action: 'mailbox.paused',
      entityType: 'Mailbox',
      entityId: mailboxId,
      reason: `${reason}: ${detail}`,
      after: { status: 'PAUSED', pauseReason: reason },
    });
    return true;
  });
}
