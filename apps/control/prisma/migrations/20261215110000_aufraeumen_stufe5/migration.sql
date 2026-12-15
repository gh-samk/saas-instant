-- Stufe 5 (Aufräumen): Aufnahmeformular, Newsletter und Einwilligungen sind entfernt; die Rundmail ist zur Mitteilung je App
-- geworden. Diese Migration löscht DAUERHAFT, mit Zustimmung der Betreiberin:
--   - die Tabelle "Consent" samt allen Einwilligungen (Newsletter, Sperreinträge),
--   - die Tabelle "IntakeAccess" (Aufnahme-Zugänge) und die Tabelle "MailTemplate" (gespeicherte Rundmail-Vorlagen),
--   - die Mailtexte der Art "intake" (Einrichtungsbogen-Mail) in "AppMailTemplate"; die Art verschwindet aus dem Typ "AppMailKind",
--   - den Typ "ConsentStatus",
--   - die Spalten Company.intakeCompletedAt, intakeLinkSentAt, newsletterConsentStatus und MailDelivery.consentId/templateId
--     samt ihren Fremdschlüsseln und Indizes.
-- Noch nicht versendete werbliche Mailzeilen werden als „abgebrochen“ vermerkt (siehe unten); versendete bleiben als Protokoll.
-- Die Organisationsdaten aus dem Aufnahmeformular stehen längst in "Company" und bleiben unberührt.
-- Alles läuft in EINER Transaktion: scheitert ein Schritt, bleibt die Datenbank unverändert.

BEGIN;

-- Noch nicht versendete Rundmails (alte Warteschlange) wären nach der Umstellung unsichtbar liegen geblieben: abbrechen.
-- Der neue Versandlauf nimmt nur Mitteilungen auf ("notice:"-Schlüssel).
UPDATE "MailDelivery"
SET "deliveryStatus" = 'failed', "lastErrorClass" = 'abgebrochen'
WHERE "channel" = 'marketing' AND "deliveryStatus" IN ('queued', 'sending');

-- Die Art "intake" gibt es nicht mehr; angepasste Texte dazu entfallen, bevor der Aufzählungstyp ohne sie neu entsteht.
DELETE FROM "AppMailTemplate" WHERE "kind" = 'intake';

-- AlterEnum
CREATE TYPE "AppMailKind_new" AS ENUM ('confirmation', 'demo', 'setup', 'trial_reminder', 'paused', 'rejection', 'trial_extended');
ALTER TABLE "AppMailTemplate" ALTER COLUMN "kind" TYPE "AppMailKind_new" USING ("kind"::text::"AppMailKind_new");
ALTER TYPE "AppMailKind" RENAME TO "AppMailKind_old";
ALTER TYPE "AppMailKind_new" RENAME TO "AppMailKind";
DROP TYPE "AppMailKind_old";

-- DropForeignKey
ALTER TABLE "Consent" DROP CONSTRAINT "Consent_companyId_fkey";

-- DropForeignKey
ALTER TABLE "IntakeAccess" DROP CONSTRAINT "IntakeAccess_companyId_fkey";

-- DropForeignKey
ALTER TABLE "IntakeAccess" DROP CONSTRAINT "IntakeAccess_subscriptionId_fkey";

-- DropForeignKey
ALTER TABLE "MailDelivery" DROP CONSTRAINT "MailDelivery_consentId_fkey";

-- DropForeignKey
ALTER TABLE "MailDelivery" DROP CONSTRAINT "MailDelivery_templateId_fkey";

-- DropIndex
DROP INDEX "MailDelivery_consentId_idx";

-- DropIndex
DROP INDEX "MailDelivery_templateId_idx";

-- AlterTable
ALTER TABLE "Company" DROP COLUMN "intakeCompletedAt",
DROP COLUMN "intakeLinkSentAt",
DROP COLUMN "newsletterConsentStatus";

-- AlterTable
ALTER TABLE "MailDelivery" DROP COLUMN "consentId",
DROP COLUMN "templateId";

-- DropTable
DROP TABLE "Consent";

-- DropTable
DROP TABLE "IntakeAccess";

-- DropTable
DROP TABLE "MailTemplate";

-- DropEnum
DROP TYPE "ConsentStatus";

COMMIT;
