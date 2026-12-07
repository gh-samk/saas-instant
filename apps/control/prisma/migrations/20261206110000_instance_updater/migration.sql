-- CreateEnum
CREATE TYPE "UpdateState" AS ENUM ('idle', 'running', 'failed');

-- AlterTable
ALTER TABLE "App" ADD COLUMN "autoUpdate" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "App" ADD COLUMN "latestVersion" TEXT;
ALTER TABLE "App" ADD COLUMN "latestVersionCheckedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Instance" ADD COLUMN "deployedVersion" TEXT;
ALTER TABLE "Instance" ADD COLUMN "updateState" "UpdateState" NOT NULL DEFAULT 'idle';
ALTER TABLE "Instance" ADD COLUMN "updateMessage" TEXT;
ALTER TABLE "Instance" ADD COLUMN "updateStartedAt" TIMESTAMP(3);
