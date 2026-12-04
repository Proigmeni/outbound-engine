-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "targetCampaignId" UUID;

-- CreateIndex
CREATE INDEX "Lead_targetCampaignId_idx" ON "Lead"("targetCampaignId");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_targetCampaignId_clientId_fkey" FOREIGN KEY ("targetCampaignId", "clientId") REFERENCES "Campaign"("id", "clientId") ON DELETE RESTRICT ON UPDATE CASCADE;

