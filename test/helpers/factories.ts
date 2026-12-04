import { randomBytes, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../src/generated/prisma/client.js';
import { SecretBox } from '../../src/lib/crypto.js';

/**
 * Factories for every model. Each takes the (unscoped) test client plus overrides,
 * creates any parent rows it needs, and returns the created row.
 */

let seq = 0;
const uniq = () => `${++seq}${randomUUID().slice(0, 6)}`;

export const testSecretBox = new SecretBox(new Map([[1, randomBytes(32)]]), 1);

export const TEST_CREDENTIALS = { smtpPassword: 'smtp-test-password', imapPassword: 'imap-test-password' };

export async function makeClient(db: PrismaClient, o: Partial<Prisma.ClientUncheckedCreateInput> = {}) {
  const n = uniq();
  return db.client.create({
    data: {
      name: `Client ${n}`,
      slug: `client-${n}`,
      offer: 'We help B2B teams book more meetings.',
      icpCriteria: { titles: ['Head of Sales'], industries: ['SaaS'] },
      senderPersona: { name: 'Alex', role: 'Founder' },
      timezone: 'America/New_York',
      ...o,
    },
  });
}

export async function makeDomain(db: PrismaClient, o: Partial<Prisma.DomainUncheckedCreateInput> = {}) {
  const clientId = o.clientId ?? (await makeClient(db)).id;
  return db.domain.create({
    data: { name: `try${uniq()}.example.com`, ownershipType: 'MANAGED', ...o, clientId },
  });
}

export async function makeMailbox(db: PrismaClient, o: Partial<Prisma.MailboxUncheckedCreateInput> = {}) {
  const domain = o.domainId
    ? await db.domain.findUniqueOrThrow({ where: { id: o.domainId } })
    : await makeDomain(db, o.clientId ? { clientId: o.clientId } : {});
  const sealed = testSecretBox.seal(TEST_CREDENTIALS);
  const local = `sender${uniq()}`;
  return db.mailbox.create({
    data: {
      email: `${local}@${domain.name}`,
      displayName: 'Alex Sender',
      provider: 'GOOGLE_WORKSPACE',
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      imapHost: 'imap.example.com',
      username: `${local}@${domain.name}`,
      credCiphertext: sealed.ciphertext,
      credIv: sealed.iv,
      credAuthTag: sealed.authTag,
      credKeyVersion: sealed.keyVersion,
      ...o,
      clientId: domain.clientId,
      domainId: domain.id,
    },
  });
}

export async function makeMailboxDailyStat(db: PrismaClient, o: Partial<Prisma.MailboxDailyStatUncheckedCreateInput> = {}) {
  const mailbox = o.mailboxId
    ? await db.mailbox.findUniqueOrThrow({ where: { id: o.mailboxId } })
    : await makeMailbox(db, o.clientId ? { clientId: o.clientId } : {});
  return db.mailboxDailyStat.create({
    data: { day: new Date('2026-01-05'), ...o, clientId: mailbox.clientId, mailboxId: mailbox.id },
  });
}

export async function makeSuppression(db: PrismaClient, o: Partial<Prisma.SuppressionEntryUncheckedCreateInput> = {}) {
  const clientId = o.clientId ?? (await makeClient(db)).id;
  return db.suppressionEntry.create({
    data: { type: 'EMAIL', value: `blocked${uniq()}@example.org`, reason: 'MANUAL', ...o, clientId },
  });
}

export async function makeCampaign(db: PrismaClient, o: Partial<Prisma.CampaignUncheckedCreateInput> = {}) {
  const clientId = o.clientId ?? (await makeClient(db)).id;
  return db.campaign.create({
    data: { name: `Campaign ${uniq()}`, timezone: 'America/New_York', ...o, clientId },
  });
}

export async function makeSequenceStep(db: PrismaClient, o: Partial<Prisma.SequenceStepUncheckedCreateInput> = {}) {
  const campaign = o.campaignId
    ? await db.campaign.findUniqueOrThrow({ where: { id: o.campaignId } })
    : await makeCampaign(db, o.clientId ? { clientId: o.clientId } : {});
  return db.sequenceStep.create({
    data: { stepNumber: 1, instructions: 'Open with a specific observation about their company.', ...o, clientId: campaign.clientId, campaignId: campaign.id },
  });
}

export async function makeLead(db: PrismaClient, o: Partial<Prisma.LeadUncheckedCreateInput> = {}) {
  const clientId = o.clientId ?? (await makeClient(db)).id;
  const n = uniq();
  const companyDomain = o.companyDomain ?? `prospect${n}.example.net`;
  const email = o.email ?? `jane${n}@${companyDomain}`;
  return db.lead.create({
    data: {
      firstName: 'Jane',
      lastName: 'Prospect',
      title: 'Head of Sales',
      companyName: `Prospect ${n}`,
      companyDomain,
      source: 'CSV',
      ...o,
      email,
      emailDomain: o.emailDomain ?? email.split('@')[1]!,
      clientId,
    },
  });
}

export async function makeEnrollment(db: PrismaClient, o: Partial<Prisma.CampaignEnrollmentUncheckedCreateInput> = {}) {
  const clientId = o.clientId ?? (await makeClient(db)).id;
  const campaignId = o.campaignId ?? (await makeCampaign(db, { clientId })).id;
  const leadId = o.leadId ?? (await makeLead(db, { clientId })).id;
  return db.campaignEnrollment.create({ data: { ...o, clientId, campaignId, leadId } });
}

export async function makeDraft(db: PrismaClient, o: Partial<Prisma.EmailDraftUncheckedCreateInput> = {}) {
  const enrollment = o.enrollmentId
    ? await db.campaignEnrollment.findUniqueOrThrow({ where: { id: o.enrollmentId } })
    : await makeEnrollment(db, o.clientId ? { clientId: o.clientId } : {});
  return db.emailDraft.create({
    data: {
      stepNumber: 1,
      subject: 'Quick question',
      bodyText: 'Hi Jane, noticed your team is hiring SDRs.',
      ...o,
      clientId: enrollment.clientId,
      enrollmentId: enrollment.id,
    },
  });
}

export async function makeSentEmail(db: PrismaClient, o: Partial<Prisma.SentEmailUncheckedCreateInput> = {}) {
  const enrollment = o.enrollmentId
    ? await db.campaignEnrollment.findUniqueOrThrow({ where: { id: o.enrollmentId } })
    : await makeEnrollment(db, o.clientId ? { clientId: o.clientId } : {});
  const mailboxId = o.mailboxId ?? (await makeMailbox(db, { clientId: enrollment.clientId })).id;
  const mailbox = await db.mailbox.findUniqueOrThrow({ where: { id: mailboxId } });
  const lead = await db.lead.findUniqueOrThrow({ where: { id: enrollment.leadId } });
  return db.sentEmail.create({
    data: {
      stepNumber: 1,
      status: 'SENT',
      messageId: `<${randomUUID()}@${mailbox.email.split('@')[1]}>`,
      fromEmail: mailbox.email,
      toEmail: lead.email,
      subject: 'Quick question',
      bodyText: 'Hi Jane, noticed your team is hiring SDRs.',
      sentAt: new Date(),
      ...o,
      clientId: enrollment.clientId,
      enrollmentId: enrollment.id,
      leadId: enrollment.leadId,
      mailboxId,
    },
  });
}

export async function makeInboundMessage(db: PrismaClient, o: Partial<Prisma.InboundMessageUncheckedCreateInput> = {}) {
  const mailbox = o.mailboxId
    ? await db.mailbox.findUniqueOrThrow({ where: { id: o.mailboxId } })
    : await makeMailbox(db, o.clientId ? { clientId: o.clientId } : {});
  return db.inboundMessage.create({
    data: {
      imapFolder: 'INBOX',
      imapUidValidity: 1n,
      imapUid: BigInt(++seq),
      fromEmail: 'jane@prospect.example.net',
      subject: 'Re: Quick question',
      bodyText: 'Sounds interesting, tell me more.',
      receivedAt: new Date(),
      type: 'REPLY',
      ...o,
      clientId: mailbox.clientId,
      mailboxId: mailbox.id,
    },
  });
}
