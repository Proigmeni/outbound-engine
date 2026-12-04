-- AlterEnum
ALTER TYPE "PauseReason" ADD VALUE 'SENDER_REFUSED';

-- AlterTable
ALTER TABLE "CampaignEnrollment" ADD COLUMN     "reservedAt" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "CampaignEnrollment_reservedAt_idx" ON "CampaignEnrollment"("reservedAt");

