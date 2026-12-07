import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Die EINE Baseline-Migration: Prisma erzeugt die Tabellen aus dem Schema,
 * aber Trigger, Prüfregeln und der Status-Typ stehen von Hand darin. Dieser
 * Test hält fest, dass die handgeschriebenen Teile bei jeder Neuerzeugung der
 * Baseline erhalten bleiben (Prisma lässt sie beim Erzeugen weg).
 */

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const directories = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .sort((a, b) => a.name.localeCompare(b.name));
const BASELINE = directories.find((d) => d.name.endsWith('_baseline'))!;
const SQL = readFileSync(join(MIGRATIONS, BASELINE.name, 'migration.sql'), 'utf8');

describe('Baseline-Migration', () => {
  it('gibt es genau einmal; spätere Migrationen sind additiv', () => {
    expect(directories.filter((d) => d.name.endsWith('_baseline'))).toHaveLength(1);
  });

  it('kennt die sieben Abo-Phasen mit Vorgabe, Index und je App ein Abo je Organisation', () => {
    expect(SQL).toContain(`CREATE TYPE "SubscriptionPhase" AS ENUM ('inquiry', 'demo', 'trial', 'paying', 'paused', 'exempt', 'ended')`);
    expect(SQL).toContain(`"phase" "SubscriptionPhase" NOT NULL DEFAULT 'inquiry'`);
    expect(SQL).toContain('CREATE INDEX "Subscription_phase_idx"');
    expect(SQL).toContain('CREATE UNIQUE INDEX "Subscription_companyId_appId_key"');
  });

  it('führt keinen Status mehr an der Organisation', () => {
    expect(SQL).not.toContain('CREATE TYPE "CompanyStatus"');
    expect(SQL).not.toContain('"Company_status_idx"');
  });

  it('erzwingt die Singletons Installation, IssuerProfile und BackupTarget; die Preisliste ist je App eine Zeile', () => {
    for (const table of ['Installation', 'IssuerProfile', 'BackupTarget']) {
      expect(SQL).toMatch(new RegExp(`ALTER TABLE "${table}" ADD CONSTRAINT "\\w+" CHECK \\("id" = 'singleton'\\)`));
    }
    expect(SQL).not.toMatch(/ALTER TABLE "PriceList" ADD CONSTRAINT "\w+" CHECK/);
    expect(SQL).toContain('CONSTRAINT "PriceList_pkey" PRIMARY KEY ("appId")');
  });

  it('hält die GoBD-Trigger für Rechnungen, Posten und das Audit-Protokoll', () => {
    for (const trigger of [
      'Invoice_gobd_no_delete',
      'InvoiceLine_gobd_no_delete',
      'InvoiceLine_gobd_no_update',
      'Invoice_gobd_guard_update',
      'AuditLog_append_only',
    ]) {
      expect(SQL).toContain(`CREATE TRIGGER "${trigger}"`);
    }
    for (const fn of [
      'gobd_block_invoice_delete',
      'gobd_block_invoice_line_change',
      'gobd_guard_invoice_update',
      'gobd_audit_log_append_only',
    ]) {
      expect(SQL).toContain(`CREATE FUNCTION ${fn}()`);
    }
  });

  it('führt die Preisstufen je App: Schlüssel nur je App eindeutig', () => {
    expect(SQL).toContain('CREATE UNIQUE INDEX "PriceTier_appId_key_key" ON "PriceTier"("appId", "key")');
    expect(SQL).not.toContain('"PriceTier_key_key"');
  });
});
