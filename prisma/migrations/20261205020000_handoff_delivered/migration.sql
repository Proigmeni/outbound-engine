-- AlterTable
ALTER TABLE "InboundMessage" ADD COLUMN     "handoffDelivered" TEXT[] DEFAULT ARRAY[]::TEXT[];

