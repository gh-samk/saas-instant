-- Stufe 6 (Rechnungen): Jede Rechnung gehört zu genau einem Abo und damit zu einer App; je App ein eigener lückenloser
-- Nummernkreis `<KÜRZEL>-<JJJJ>-<NNNN>`. In Produktion gibt es noch keine Rechnungen, deshalb wird "subscriptionId" direkt
-- als NOT NULL angelegt. Gibt es doch welche, bricht die Migration ab, statt sie zu raten oder zu löschen.
-- Alles läuft in EINER Transaktion: scheitert ein Schritt, bleibt die Datenbank unverändert.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Invoice") THEN
    RAISE EXCEPTION 'Stufe 6 abgebrochen: Es gibt bereits Rechnungen. Sie müssen von Hand je einem Abo zugeordnet werden (Invoice.subscriptionId), bevor diese Migration laufen kann.';
  END IF;
END $$;

-- AlterTable
ALTER TABLE "App" ADD COLUMN     "invoicePrefix" TEXT;
ALTER TABLE "App" ADD CONSTRAINT "App_invoicePrefix_format" CHECK ("invoicePrefix" ~ '^[A-Z0-9]{2,6}$');

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "subscriptionId" TEXT NOT NULL;

-- CreateTable
CREATE TABLE "InvoiceCounter" (
    "appId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "last" INTEGER NOT NULL,

    CONSTRAINT "InvoiceCounter_pkey" PRIMARY KEY ("appId","year")
);

-- CreateIndex
CREATE UNIQUE INDEX "App_invoicePrefix_key" ON "App"("invoicePrefix");

-- CreateIndex
CREATE INDEX "Invoice_subscriptionId_idx" ON "Invoice"("subscriptionId");

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceCounter" ADD CONSTRAINT "InvoiceCounter_appId_fkey" FOREIGN KEY ("appId") REFERENCES "App"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
