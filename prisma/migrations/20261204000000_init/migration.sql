-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "ClientStatus" AS ENUM ('ONBOARDING', 'ACTIVE', 'PAUSED', 'CHURNED');

-- CreateEnum
CREATE TYPE "OwnershipType" AS ENUM ('MANAGED', 'BYO');

-- CreateEnum
CREATE TYPE "InfraStatus" AS ENUM ('PENDING', 'WARMING', 'ACTIVE', 'PAUSED', 'RETIRED');

-- CreateEnum
CREATE TYPE "MailboxProvider" AS ENUM ('GOOGLE_WORKSPACE', 'MICROSOFT_365', 'OTHER');

-- CreateEnum
CREATE TYPE "PauseReason" AS ENUM ('BOUNCE_RATE', 'AUTH_FAILURE', 'DNS_FAILURE', 'MANUAL');

-- CreateEnum
CREATE TYPE "SuppressionType" AS ENUM ('EMAIL', 'DOMAIN');

-- CreateEnum
CREATE TYPE "SuppressionReason" AS ENUM ('CLIENT_EXCLUSION', 'UNSUBSCRIBE', 'NOT_INTERESTED', 'HARD_BOUNCE', 'MANUAL');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "LeadSource" AS ENUM ('CSV', 'SCRAPER', 'APOLLO', 'MANUAL');

-- CreateEnum
CREATE TYPE "LeadStatus" AS ENUM ('NEW', 'SUPPRESSED', 'INVALID', 'VERIFIED', 'DISQUALIFIED', 'QUALIFIED', 'RESEARCHED', 'ENROLLED', 'BOUNCED', 'DO_NOT_CONTACT');

-- CreateEnum
CREATE TYPE "VerificationStatus" AS ENUM ('UNVERIFIED', 'VALID', 'INVALID', 'CATCH_ALL', 'RISKY', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "EnrollmentStatus" AS ENUM ('DRAFTING', 'ACTIVE', 'HELD', 'REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DraftStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SENT');

-- CreateEnum
CREATE TYPE "SentEmailStatus" AS ENUM ('SENDING', 'SENT', 'FAILED', 'UNCERTAIN', 'BOUNCED');

-- CreateEnum
CREATE TYPE "InboundType" AS ENUM ('REPLY', 'BOUNCE', 'AUTO_REPLY', 'UNMATCHED');

-- CreateEnum
CREATE TYPE "ReplyClassification" AS ENUM ('INTERESTED', 'OUT_OF_OFFICE', 'NOT_INTERESTED', 'UNSUBSCRIBE', 'OTHER');

-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('OPERATOR', 'SYSTEM');

-- CreateEnum
CREATE TYPE "HandoffStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'DELIVERED', 'FAILED');

-- CreateTable
CREATE TABLE "Client" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "ClientStatus" NOT NULL DEFAULT 'ONBOARDING',
    "websiteUrl" TEXT,
    "offer" TEXT NOT NULL,
    "icpCriteria" JSONB NOT NULL,
    "senderPersona" JSONB NOT NULL,
    "forwardingEmail" TEXT,
    "forwardingWebhookUrl" TEXT,
    "webhookSecretEnc" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "requireDraftApproval" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Client_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Domain" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "ownershipType" "OwnershipType" NOT NULL,
    "status" "InfraStatus" NOT NULL DEFAULT 'PENDING',
    "pauseReason" "PauseReason",
    "infraProvider" TEXT NOT NULL DEFAULT 'manual',
    "providerRef" TEXT,
    "redirectUrl" TEXT,
    "dkimSelector" TEXT,
    "spfOk" BOOLEAN NOT NULL DEFAULT false,
    "dkimOk" BOOLEAN NOT NULL DEFAULT false,
    "dmarcOk" BOOLEAN NOT NULL DEFAULT false,
    "mxOk" BOOLEAN NOT NULL DEFAULT false,
    "redirectOk" BOOLEAN NOT NULL DEFAULT false,
    "dnsReport" JSONB,
    "dnsCheckedAt" TIMESTAMPTZ(3),
    "providerPayload" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Domain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Mailbox" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "domainId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "provider" "MailboxProvider" NOT NULL,
    "status" "InfraStatus" NOT NULL DEFAULT 'PENDING',
    "pauseReason" "PauseReason",
    "pausedAt" TIMESTAMPTZ(3),
    "smtpHost" TEXT NOT NULL,
    "smtpPort" INTEGER NOT NULL,
    "smtpSecure" BOOLEAN NOT NULL DEFAULT true,
    "imapHost" TEXT NOT NULL,
    "imapPort" INTEGER NOT NULL DEFAULT 993,
    "username" TEXT NOT NULL,
    "credCiphertext" TEXT NOT NULL,
    "credIv" TEXT NOT NULL,
    "credAuthTag" TEXT NOT NULL,
    "credKeyVersion" INTEGER NOT NULL DEFAULT 1,
    "dailyQuota" INTEGER NOT NULL DEFAULT 30,
    "warmupStartedAt" TIMESTAMPTZ(3),
    "warmupEndsAt" TIMESTAMPTZ(3),
    "activatedAt" TIMESTAMPTZ(3),
    "lastSentAt" TIMESTAMPTZ(3),
    "nextAvailableAt" TIMESTAMPTZ(3),
    "imapCursors" JSONB,
    "lastPolledAt" TIMESTAMPTZ(3),
    "authFailures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Mailbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MailboxDailyStat" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "mailboxId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "bounceCount" INTEGER NOT NULL DEFAULT 0,
    "replyCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "MailboxDailyStat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SuppressionEntry" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "type" "SuppressionType" NOT NULL,
    "value" TEXT NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "note" TEXT,
    "sourceLeadId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SuppressionEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Campaign" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "timezone" TEXT NOT NULL,
    "sendDays" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5]::INTEGER[],
    "windowStartMin" INTEGER NOT NULL DEFAULT 540,
    "windowEndMin" INTEGER NOT NULL DEFAULT 1020,
    "dailySendCap" INTEGER,
    "requireApproval" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SequenceStep" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "stepNumber" INTEGER NOT NULL,
    "delayDays" INTEGER NOT NULL DEFAULT 0,
    "instructions" TEXT NOT NULL,
    "maxWords" INTEGER NOT NULL DEFAULT 125,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SequenceStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Lead" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "emailDomain" TEXT NOT NULL,
    "firstName" TEXT,
    "lastName" TEXT,
    "title" TEXT,
    "companyName" TEXT,
    "companyDomain" TEXT,
    "companyWebsite" TEXT,
    "linkedinUrl" TEXT,
    "industry" TEXT,
    "timezone" TEXT,
    "source" "LeadSource" NOT NULL,
    "importBatchId" UUID,
    "status" "LeadStatus" NOT NULL DEFAULT 'NEW',
    "statusReason" TEXT,
    "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "verificationProvider" TEXT,
    "verifiedAt" TIMESTAMPTZ(3),
    "icpRulesPassed" BOOLEAN,
    "icpScore" DOUBLE PRECISION,
    "icpReason" TEXT,
    "researchMarkdown" TEXT,
    "researchedAt" TIMESTAMPTZ(3),
    "rawPayload" JSONB,
    "verificationPayload" JSONB,
    "researchPayload" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignEnrollment" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "mailboxId" UUID,
    "status" "EnrollmentStatus" NOT NULL DEFAULT 'DRAFTING',
    "statusReason" TEXT,
    "nextStep" INTEGER NOT NULL DEFAULT 1,
    "nextSendAt" TIMESTAMPTZ(3),
    "lastSentAt" TIMESTAMPTZ(3),
    "repliedAt" TIMESTAMPTZ(3),
    "rootMessageId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CampaignEnrollment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailDraft" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "enrollmentId" UUID NOT NULL,
    "sequenceStepId" UUID,
    "stepNumber" INTEGER NOT NULL,
    "subject" TEXT,
    "bodyText" TEXT NOT NULL,
    "status" "DraftStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "llmProvider" TEXT,
    "llmModel" TEXT,
    "promptVersion" TEXT,
    "llmPayload" JSONB,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmailDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SentEmail" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "enrollmentId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "mailboxId" UUID NOT NULL,
    "draftId" UUID,
    "stepNumber" INTEGER NOT NULL,
    "status" "SentEmailStatus" NOT NULL DEFAULT 'SENDING',
    "messageId" TEXT NOT NULL,
    "inReplyTo" TEXT,
    "references" TEXT[],
    "fromEmail" TEXT NOT NULL,
    "toEmail" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "smtpResponse" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "claimedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMPTZ(3),
    "bouncedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SentEmail_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundMessage" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "mailboxId" UUID NOT NULL,
    "sentEmailId" UUID,
    "enrollmentId" UUID,
    "leadId" UUID,
    "imapFolder" TEXT NOT NULL,
    "imapUidValidity" BIGINT NOT NULL,
    "imapUid" BIGINT NOT NULL,
    "messageId" TEXT,
    "inReplyTo" TEXT,
    "references" TEXT[],
    "fromEmail" TEXT NOT NULL,
    "subject" TEXT,
    "bodyText" TEXT,
    "rawHeaders" JSONB,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,
    "type" "InboundType" NOT NULL,
    "bounceIsHard" BOOLEAN,
    "bounceDiagnostic" TEXT,
    "classification" "ReplyClassification",
    "classificationScore" DOUBLE PRECISION,
    "classificationPayload" JSONB,
    "processedAt" TIMESTAMPTZ(3),
    "handoffStatus" "HandoffStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "handoffAttempts" INTEGER NOT NULL DEFAULT 0,
    "handoffAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboundMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" UUID NOT NULL,
    "clientId" UUID,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" UUID,
    "reason" TEXT,
    "before" JSONB,
    "after" JSONB,
    "metadata" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Client_slug_key" ON "Client"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "Domain_name_key" ON "Domain"("name");

-- CreateIndex
CREATE INDEX "Domain_clientId_status_idx" ON "Domain"("clientId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Domain_id_clientId_key" ON "Domain"("id", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "Mailbox_email_key" ON "Mailbox"("email");

-- CreateIndex
CREATE INDEX "Mailbox_clientId_status_nextAvailableAt_idx" ON "Mailbox"("clientId", "status", "nextAvailableAt");

-- CreateIndex
CREATE INDEX "Mailbox_status_lastPolledAt_idx" ON "Mailbox"("status", "lastPolledAt");

-- CreateIndex
CREATE INDEX "Mailbox_domainId_idx" ON "Mailbox"("domainId");

-- CreateIndex
CREATE UNIQUE INDEX "Mailbox_id_clientId_key" ON "Mailbox"("id", "clientId");

-- CreateIndex
CREATE INDEX "MailboxDailyStat_clientId_day_idx" ON "MailboxDailyStat"("clientId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "MailboxDailyStat_mailboxId_day_key" ON "MailboxDailyStat"("mailboxId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "SuppressionEntry_clientId_type_value_key" ON "SuppressionEntry"("clientId", "type", "value");

-- CreateIndex
CREATE INDEX "Campaign_status_idx" ON "Campaign"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Campaign_id_clientId_key" ON "Campaign"("id", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "Campaign_clientId_name_key" ON "Campaign"("clientId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "SequenceStep_campaignId_stepNumber_key" ON "SequenceStep"("campaignId", "stepNumber");

-- CreateIndex
CREATE UNIQUE INDEX "SequenceStep_id_clientId_key" ON "SequenceStep"("id", "clientId");

-- CreateIndex
CREATE INDEX "Lead_clientId_status_idx" ON "Lead"("clientId", "status");

-- CreateIndex
CREATE INDEX "Lead_clientId_emailDomain_idx" ON "Lead"("clientId", "emailDomain");

-- CreateIndex
CREATE INDEX "Lead_clientId_importBatchId_idx" ON "Lead"("clientId", "importBatchId");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_clientId_email_key" ON "Lead"("clientId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_id_clientId_key" ON "Lead"("id", "clientId");

-- CreateIndex
CREATE INDEX "CampaignEnrollment_clientId_status_nextSendAt_idx" ON "CampaignEnrollment"("clientId", "status", "nextSendAt");

-- CreateIndex
CREATE INDEX "CampaignEnrollment_mailboxId_status_idx" ON "CampaignEnrollment"("mailboxId", "status");

-- CreateIndex
CREATE INDEX "CampaignEnrollment_leadId_idx" ON "CampaignEnrollment"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignEnrollment_campaignId_leadId_key" ON "CampaignEnrollment"("campaignId", "leadId");

-- CreateIndex
CREATE UNIQUE INDEX "CampaignEnrollment_id_clientId_key" ON "CampaignEnrollment"("id", "clientId");

-- CreateIndex
CREATE INDEX "EmailDraft_clientId_status_createdAt_idx" ON "EmailDraft"("clientId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailDraft_enrollmentId_stepNumber_key" ON "EmailDraft"("enrollmentId", "stepNumber");

-- CreateIndex
CREATE UNIQUE INDEX "EmailDraft_id_clientId_key" ON "EmailDraft"("id", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "SentEmail_draftId_key" ON "SentEmail"("draftId");

-- CreateIndex
CREATE UNIQUE INDEX "SentEmail_messageId_key" ON "SentEmail"("messageId");

-- CreateIndex
CREATE INDEX "SentEmail_clientId_mailboxId_sentAt_idx" ON "SentEmail"("clientId", "mailboxId", "sentAt");

-- CreateIndex
CREATE INDEX "SentEmail_clientId_leadId_idx" ON "SentEmail"("clientId", "leadId");

-- CreateIndex
CREATE INDEX "SentEmail_status_claimedAt_idx" ON "SentEmail"("status", "claimedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SentEmail_enrollmentId_stepNumber_key" ON "SentEmail"("enrollmentId", "stepNumber");

-- CreateIndex
CREATE UNIQUE INDEX "SentEmail_id_clientId_key" ON "SentEmail"("id", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "SentEmail_draftId_clientId_key" ON "SentEmail"("draftId", "clientId");

-- CreateIndex
CREATE INDEX "InboundMessage_clientId_type_receivedAt_idx" ON "InboundMessage"("clientId", "type", "receivedAt");

-- CreateIndex
CREATE INDEX "InboundMessage_clientId_handoffStatus_idx" ON "InboundMessage"("clientId", "handoffStatus");

-- CreateIndex
CREATE INDEX "InboundMessage_enrollmentId_idx" ON "InboundMessage"("enrollmentId");

-- CreateIndex
CREATE INDEX "InboundMessage_messageId_idx" ON "InboundMessage"("messageId");

-- CreateIndex
CREATE UNIQUE INDEX "InboundMessage_mailboxId_imapFolder_imapUidValidity_imapUid_key" ON "InboundMessage"("mailboxId", "imapFolder", "imapUidValidity", "imapUid");

-- CreateIndex
CREATE INDEX "AuditLog_clientId_createdAt_idx" ON "AuditLog"("clientId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_entityType_entityId_createdAt_idx" ON "AuditLog"("entityType", "entityId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");

-- AddForeignKey
ALTER TABLE "Domain" ADD CONSTRAINT "Domain_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mailbox" ADD CONSTRAINT "Mailbox_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mailbox" ADD CONSTRAINT "Mailbox_domainId_clientId_fkey" FOREIGN KEY ("domainId", "clientId") REFERENCES "Domain"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailboxDailyStat" ADD CONSTRAINT "MailboxDailyStat_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailboxDailyStat" ADD CONSTRAINT "MailboxDailyStat_mailboxId_clientId_fkey" FOREIGN KEY ("mailboxId", "clientId") REFERENCES "Mailbox"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SuppressionEntry" ADD CONSTRAINT "SuppressionEntry_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SequenceStep" ADD CONSTRAINT "SequenceStep_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SequenceStep" ADD CONSTRAINT "SequenceStep_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "Campaign"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignEnrollment" ADD CONSTRAINT "CampaignEnrollment_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignEnrollment" ADD CONSTRAINT "CampaignEnrollment_campaignId_clientId_fkey" FOREIGN KEY ("campaignId", "clientId") REFERENCES "Campaign"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignEnrollment" ADD CONSTRAINT "CampaignEnrollment_leadId_clientId_fkey" FOREIGN KEY ("leadId", "clientId") REFERENCES "Lead"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignEnrollment" ADD CONSTRAINT "CampaignEnrollment_mailboxId_clientId_fkey" FOREIGN KEY ("mailboxId", "clientId") REFERENCES "Mailbox"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailDraft" ADD CONSTRAINT "EmailDraft_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailDraft" ADD CONSTRAINT "EmailDraft_enrollmentId_clientId_fkey" FOREIGN KEY ("enrollmentId", "clientId") REFERENCES "CampaignEnrollment"("id", "clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailDraft" ADD CONSTRAINT "EmailDraft_sequenceStepId_clientId_fkey" FOREIGN KEY ("sequenceStepId", "clientId") REFERENCES "SequenceStep"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentEmail" ADD CONSTRAINT "SentEmail_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentEmail" ADD CONSTRAINT "SentEmail_enrollmentId_clientId_fkey" FOREIGN KEY ("enrollmentId", "clientId") REFERENCES "CampaignEnrollment"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentEmail" ADD CONSTRAINT "SentEmail_leadId_clientId_fkey" FOREIGN KEY ("leadId", "clientId") REFERENCES "Lead"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentEmail" ADD CONSTRAINT "SentEmail_mailboxId_clientId_fkey" FOREIGN KEY ("mailboxId", "clientId") REFERENCES "Mailbox"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SentEmail" ADD CONSTRAINT "SentEmail_draftId_clientId_fkey" FOREIGN KEY ("draftId", "clientId") REFERENCES "EmailDraft"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundMessage" ADD CONSTRAINT "InboundMessage_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundMessage" ADD CONSTRAINT "InboundMessage_mailboxId_clientId_fkey" FOREIGN KEY ("mailboxId", "clientId") REFERENCES "Mailbox"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundMessage" ADD CONSTRAINT "InboundMessage_sentEmailId_clientId_fkey" FOREIGN KEY ("sentEmailId", "clientId") REFERENCES "SentEmail"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundMessage" ADD CONSTRAINT "InboundMessage_enrollmentId_clientId_fkey" FOREIGN KEY ("enrollmentId", "clientId") REFERENCES "CampaignEnrollment"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundMessage" ADD CONSTRAINT "InboundMessage_leadId_clientId_fkey" FOREIGN KEY ("leadId", "clientId") REFERENCES "Lead"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

