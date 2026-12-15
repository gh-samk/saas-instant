-- CreateEnum
CREATE TYPE "EmailConfirmationKind" AS ENUM ('attach_subscription', 'contact_change');

-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "organisationChangedAt" TIMESTAMP(3);
ALTER TABLE "Company" ADD COLUMN     "organisationChangedByName" TEXT;
ALTER TABLE "Company" ADD COLUMN     "organisationChangedByRole" TEXT;

-- AlterTable
ALTER TABLE "App" ADD COLUMN     "contractCheckPassed" BOOLEAN;
ALTER TABLE "App" ADD COLUMN     "contractCheckResult" JSONB;
ALTER TABLE "App" ADD COLUMN     "contractCheckedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "OrganisationSync" (
    "id" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "lastSent" JSONB,
    "lastSyncedAt" TIMESTAMP(3),
    "pullPending" BOOLEAN NOT NULL DEFAULT false,
    "pushPending" BOOLEAN NOT NULL DEFAULT false,
    "pendingSince" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationSync_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganisationNotice" (
    "instanceId" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "signature" TEXT,

    CONSTRAINT "OrganisationNotice_pkey" PRIMARY KEY ("instanceId","nonce")
);

-- CreateTable
CREATE TABLE "EmailConfirmation" (
    "id" TEXT NOT NULL,
    "kind" "EmailConfirmationKind" NOT NULL,
    "companyId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "registrationKind" "InquiryKind",
    "paymentInterval" "PaymentInterval",
    "newEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailConfirmation_pkey" PRIMARY KEY ("id")
);

-- Eine Kontaktadresse gehört zu genau einer Organisation: Der Blind-Index wird eindeutig. Bestehende Dubletten müssen
-- vorher von Hand bereinigt werden; die Migration bricht sonst mit einer klaren Meldung ab, statt Daten zu verändern.
-- Ohne Kontaktadresse gibt es keinen Index; sonst zählten „keine Adresse“ als Dublette.
UPDATE "Company" SET "contactEmailIdx" = NULL WHERE "contactEmail" IS NULL;

DO $$
DECLARE duplicates integer;
BEGIN
  SELECT count(*) INTO duplicates FROM (
    SELECT "contactEmailIdx" FROM "Company" WHERE "contactEmailIdx" IS NOT NULL GROUP BY "contactEmailIdx" HAVING count(*) > 1
  ) AS d;
  IF duplicates > 0 THEN
    RAISE EXCEPTION 'Migration abgebrochen: % Kontaktadresse(n) gehören mehreren Organisationen. Ablauf: (1) Dubletten finden mit: SELECT "contactEmailIdx", count(*), array_agg("id") FROM "Company" WHERE "contactEmailIdx" IS NOT NULL GROUP BY 1 HAVING count(*) > 1; (2) die Organisationen zusammenführen oder eine Adresse ändern; (3) die abgebrochene Migration freigeben: prisma migrate resolve --rolled-back 20261215100000_organisation_hub; (4) prisma migrate deploy erneut ausführen. Siehe docs/operations/migration-organisation-hub.md.', duplicates;
  END IF;
END $$;

-- DropIndex
DROP INDEX "Company_contactEmailIdx_idx";

-- CreateIndex
CREATE UNIQUE INDEX "Company_contactEmailIdx_key" ON "Company"("contactEmailIdx");

-- CreateIndex
CREATE UNIQUE INDEX "OrganisationSync_instanceId_key" ON "OrganisationSync"("instanceId");

-- CreateIndex
CREATE INDEX "OrganisationSync_pullPending_pushPending_nextAttemptAt_idx" ON "OrganisationSync"("pullPending", "pushPending", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "OrganisationNotice_receivedAt_idx" ON "OrganisationNotice"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailConfirmation_tokenHash_key" ON "EmailConfirmation"("tokenHash");

-- CreateIndex
CREATE INDEX "EmailConfirmation_companyId_idx" ON "EmailConfirmation"("companyId");

-- AddForeignKey
ALTER TABLE "OrganisationSync" ADD CONSTRAINT "OrganisationSync_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "Instance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailConfirmation" ADD CONSTRAINT "EmailConfirmation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

