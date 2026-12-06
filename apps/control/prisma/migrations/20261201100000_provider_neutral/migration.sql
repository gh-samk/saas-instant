-- Anbieterneutrale Instanz: Anbietername + Kennung statt Coolify-Feldern, Umgebung verschlüsselt.
ALTER TABLE "Instance" RENAME COLUMN "coolifyApplicationId" TO "providerRef";
ALTER TABLE "Instance" DROP COLUMN "coolifyDatabaseId";
ALTER TABLE "Instance" ADD COLUMN "provider" TEXT NOT NULL DEFAULT 'coolify';
ALTER TABLE "Instance" ADD COLUMN "environmentEncrypted" TEXT;

ALTER TABLE "InstanceRestore" RENAME COLUMN "coolifyApplicationId" TO "providerRef";
ALTER TABLE "InstanceRestore" ADD COLUMN "environmentEncrypted" TEXT;
