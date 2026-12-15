import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '.prisma/control-client';

/**
 * Die Migration "aufraeumen_stufe5" auf einer Datenbank, die noch Einwilligungen, Aufnahme-Zugänge und Rundmail-Vorlagen
 * trägt: Sie muss durchlaufen, die Tabellen und Spalten entfernen und den Rest (Organisationen, Mail-Protokoll) stehen lassen.
 *
 * Eigene Hilfsdatenbank (`<Integrationsdatenbank>_migration_stufe5`): bis zur Vorgängerin migriert, befüllt, dann erst die
 * Migration. Die Integrationsdatenbank selbst steht schon auf dem neuen Stand und bliebe für diesen Beleg wertlos.
 */

jest.setTimeout(120_000);

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const PRISMA = join(__dirname, '..', 'node_modules', '.bin', 'prisma');
const THIS_ONE = '20261215110000_aufraeumen_stufe5';

const targetUrl = new URL(process.env.DATABASE_URL ?? '');
const databaseName = `${decodeURIComponent(targetUrl.pathname).replace(/^\//, '')}_migration_stufe5`;
const url = new URL(targetUrl);
url.pathname = `/${databaseName}`;

const admin = new PrismaClient({ datasources: { db: { url: targetUrl.toString() } } });
const probe = new PrismaClient({ datasources: { db: { url: url.toString() } } });

function execute(args: string[], input?: string): void {
  const result = spawnSync(PRISMA, ['db', 'execute', ...args, '--url', url.toString()], { encoding: 'utf8', input });
  if (result.status !== 0) throw new Error(`prisma db execute: ${result.stderr || result.stdout}`);
}

const labels = async (type: string): Promise<string[]> =>
  (await probe.$queryRawUnsafe<{ label: string }[]>(
    `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = '${type}' ORDER BY e.enumsortorder`,
  )).map((row) => row.label);
const exists = async (table: string): Promise<boolean> =>
  (await probe.$queryRawUnsafe<{ found: boolean }[]>(`SELECT to_regclass('"${table}"') IS NOT NULL AS found`))[0]!.found;
const columns = async (table: string): Promise<string[]> =>
  (await probe.$queryRawUnsafe<{ column_name: string }[]>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = '${table}' AND table_schema = current_schema()`,
  )).map((row) => row.column_name);

beforeAll(async () => {
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
  await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
  const before = readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name < THIS_ONE)
    .map((entry) => entry.name)
    .sort();
  for (const name of before) execute(['--file', join(MIGRATIONS, name, 'migration.sql')]);

  execute(['--stdin'], `
    INSERT INTO "Company" ("id", "name", "updatedAt", "intakeCompletedAt", "newsletterConsentStatus")
      VALUES ('c1', 'Beispiel e. V.', now(), now(), 'confirmed');
    INSERT INTO "App" ("id", "slug", "name", "manifestText", "manifestHash", "demoEnabled", "trialDays", "updatedAt")
      VALUES ('a1', 'beispiel', 'Beispiel', '', '', true, 14, now());
    INSERT INTO "Consent" ("id", "email", "companyId", "status", "formText")
      VALUES ('k1', 'x', 'c1', 'confirmed', 'Ja'), ('k2', 'y', NULL, 'unsubscribed', 'Ja');
    INSERT INTO "AppMailTemplate" ("id", "appId", "kind", "subject", "text", "updatedAt")
      VALUES ('t1', 'a1', 'intake', 'S', 'T {{link}}', now()), ('t2', 'a1', 'paused', 'S', 'T', now());
    INSERT INTO "MailDelivery" ("id", "companyId", "recipientAddress", "channel", "subject", "contentSnapshot", "deliveryStatus", "consentId")
      VALUES ('m1', 'c1', 'x', 'marketing', 'Rundmail', 'Text', 'queued', 'k1'),
             ('m2', 'c1', 'x', 'marketing', 'Rundmail', 'Text', 'sent', 'k1'),
             ('m3', 'c1', 'x', 'transactional', 'Bestätigung', 'Text', 'queued', NULL);
  `);
  execute(['--file', join(MIGRATIONS, THIS_ONE, 'migration.sql')]);
});

afterAll(async () => {
  await probe.$disconnect();
  await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
  await admin.$disconnect();
});

describe('Migration aufraeumen_stufe5 auf einer Datenbank mit Einwilligungen', () => {
  it('entfernt Einwilligungen, Aufnahme-Zugänge, Rundmail-Vorlagen und den Aufzählungstyp ConsentStatus', async () => {
    for (const table of ['Consent', 'IntakeAccess', 'MailTemplate']) expect(await exists(table)).toBe(false);
    expect(await labels('ConsentStatus')).toEqual([]);
  });

  it('entfernt die Spalten, lässt die Organisation aber stehen', async () => {
    const company = await columns('Company');
    for (const gone of ['intakeCompletedAt', 'intakeLinkSentAt', 'newsletterConsentStatus']) expect(company).not.toContain(gone);
    const mail = await columns('MailDelivery');
    for (const gone of ['consentId', 'templateId']) expect(mail).not.toContain(gone);
    expect(await probe.$queryRawUnsafe(`SELECT "id", "name" FROM "Company"`)).toEqual([{ id: 'c1', name: 'Beispiel e. V.' }]);
  });

  it('nimmt die Art intake aus den Mailvorlagen: ihre Texte entfallen, die übrigen bleiben', async () => {
    expect(await labels('AppMailKind')).not.toContain('intake');
    expect(await probe.$queryRawUnsafe(`SELECT "kind"::text AS "kind" FROM "AppMailTemplate"`)).toEqual([{ kind: 'paused' }]);
  });

  it('bricht nur die unversendeten Rundmails ab; Verschicktes und Transaktionsmails bleiben unberührt', async () => {
    expect(await probe.$queryRawUnsafe(`SELECT "id", "deliveryStatus"::text AS "status", "lastErrorClass" FROM "MailDelivery" ORDER BY "id"`)).toEqual([
      { id: 'm1', status: 'failed', lastErrorClass: 'abgebrochen' },
      { id: 'm2', status: 'sent', lastErrorClass: null },
      { id: 'm3', status: 'queued', lastErrorClass: null },
    ]);
  });
});
