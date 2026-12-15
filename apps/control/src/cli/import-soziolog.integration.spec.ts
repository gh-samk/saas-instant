import { PassThrough } from 'stream';
import { PrismaClient } from '.prisma/control-client';
import { ensureApp, prisma } from '../test-support/company-provisioning';
import { keyring } from '../crypto/keyring';
import { TEST_VAULT_PASSPHRASE, unlockTestVault } from '../test-support/vault';
import { errorMessage, formatResult, ImportError, main, readPassphrase, runImport, unlockVault } from './import-soziolog';

/**
 * Import der alten SozioLog-Verwaltung gegen eine ECHTE Postgres-Datenbank.
 *
 * Die Quelle ist eine eigene, rein synthetische Hilfsdatenbank
 * (`<Integrationsdatenbank>_import_source`) mit dem Mindest-DDL der vier
 * Quelltabellen in der alten Schreibweise. Sie wird am Ende gelöscht, ebenso die
 * importierten Zeilen im Ziel.
 */

const SOURCE_DB_SUFFIX = '_import_source';
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG = { pilot: ID(1), zahlend: ID(2), beendet: ID(3), neu: ID(4), ended: ID(5) };
const NOTE = { a: ID(11), b: ID(12), c: ID(13) };
const INQUIRY = { pilot: ID(21), demo: ID(22) };
const CONSENT = { full: ID(31), loose: ID(32), conflict: ID(33) };

const CREATED = '2025-01-02T03:04:05.678Z';
const UPDATED = '2025-02-03T04:05:06.789Z';
const importedIds = [ORG, NOTE, INQUIRY, CONSENT].flatMap((ids) => Object.values(ids));

const targetUrl = new URL(process.env.DATABASE_URL ?? '');
const sourceName = `${decodeURIComponent(targetUrl.pathname).replace(/^\//, '')}${SOURCE_DB_SUFFIX}`;
const sourceUrl = new URL(targetUrl);
sourceUrl.pathname = `/${sourceName}`;

const admin = new PrismaClient({ datasources: { db: { url: targetUrl.toString() } } });
const source = new PrismaClient({ datasources: { db: { url: sourceUrl.toString() } } });

const quote = (v: unknown) => (v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
async function insert(table: string, row: Record<string, unknown>) {
  const cols = Object.keys(row).map((c) => `"${c}"`).join(', ');
  const vals = Object.values(row).map(quote).join(', ');
  await source.$executeRawUnsafe(`INSERT INTO "${table}" (${cols}) VALUES (${vals})`);
}

const DDL = [
  `CREATE TYPE "OrganisationStatus" AS ENUM ('anfrage','demo','pilot_beschlossen','pilot_laufend','zahlend','ueberpruefung_offen','ruhend','beendet')`,
  `CREATE TYPE "Zahlungsweise" AS ENUM ('jaehrlich','halbjaehrlich','monatlich')`,
  `CREATE TYPE "Zahlungsart" AS ENUM ('lastschrift','ueberweisung')`,
  `CREATE TYPE "Herkunft" AS ENUM ('formular','telefon','empfehlung','veranstaltung')`,
  `CREATE TYPE "EinwilligungStatus" AS ENUM ('unbestaetigt','bestaetigt','abgemeldet','hart_abgewiesen','spam_gemeldet')`,
  `CREATE TYPE "AnfrageArt" AS ENUM ('demo','pilot')`,
  `CREATE TYPE "AnfrageFolge" AS ENUM ('zugangsdaten_gesendet','bestaetigung_gesendet','bereits_ausgeloest','kontingent_erschoepft','versand_fehlgeschlagen')`,
  `CREATE TABLE "Organisation" (
    "id" text PRIMARY KEY, "name" text NOT NULL, "rechtsform" text, "website" text,
    "strasse" text, "hausnummer" text, "plz" text, "ort" text, "land" text,
    "rechnungName" text, "rechnungStrasse" text, "rechnungHausnummer" text, "rechnungPlz" text,
    "rechnungOrt" text, "rechnungLand" text, "rechnungEmail" text,
    "ansprechpartnerinName" text, "ansprechpartnerinEmail" text, "ansprechpartnerinTelefon" text, "ansprechpartnerinFunktion" text,
    "stellvertretungName" text, "stellvertretungEmail" text, "stellvertretungTelefon" text, "stellvertretungFunktion" text,
    "status" "OrganisationStatus" NOT NULL, "letzterStatuswechselAm" date, "preisstufe" text,
    "abweichenderBetrag" numeric(10,2), "zahlungsweise" "Zahlungsweise", "zahlungsart" "Zahlungsart",
    "sepaMandatsreferenz" text, "sepaMandatsdatum" date, "iban" text, "bic" text, "kontoinhaberin" text,
    "sepaMandatTextImWortlaut" text, "sepaMandatErteiltAm" timestamp(3), "sepaMandatIp" text,
    "aufnahmeAbgeschlossenAm" date, "aufnahmelinkVersendetAm" timestamp(3), "beschlussdatumPilot" date,
    "ueberpruefungsterminAm" date, "ueberpruefungErledigtAm" date, "instanzStartAm" date,
    "newsletterEinwilligungStatus" "EinwilligungStatus", "herkunft" "Herkunft", "notizen" text,
    "erstelltAm" timestamp(3) NOT NULL, "aktualisiertAm" timestamp(3) NOT NULL,
    "internerHinweis" text)`,
  `CREATE TABLE "Notiz" ("id" text PRIMARY KEY, "organisationId" text NOT NULL, "datum" date NOT NULL, "text" text NOT NULL,
    "vomSystem" boolean NOT NULL, "erstelltAm" timestamp(3) NOT NULL, "folge" bigserial UNIQUE)`,
  `CREATE TABLE "Einwilligung" ("id" text PRIMARY KEY, "email" text NOT NULL, "organisationId" text,
    "status" "EinwilligungStatus" NOT NULL, "angemeldetAm" timestamp(3), "ipBeiAnmeldung" text,
    "formulartextImWortlaut" text NOT NULL, "bestaetigtAm" timestamp(3), "bestaetigungsToken" text UNIQUE,
    "abgemeldetAm" timestamp(3), "abmeldeToken" text UNIQUE, "ipBeiBestaetigung" text, "quelle" text,
    "bestaetigungsmailAm" timestamp(3), "bestaetigungsmailZaehler" integer NOT NULL DEFAULT 0,
    "stillgelegtAm" timestamp(3), "sperrAnlass" text)`,
  `CREATE TABLE "Anfrage" ("id" text PRIMARY KEY, "organisationId" text NOT NULL, "art" "AnfrageArt" NOT NULL,
    "folge" "AnfrageFolge", "eingegangenAm" timestamp(3) NOT NULL)`,
  // Eine nicht übernommene Tabelle: nur gezählt.
  `CREATE TABLE "Benutzer" ("id" text PRIMARY KEY)`,
];

const org = (id: string, extra: Record<string, unknown>) => ({
  id,
  status: 'anfrage',
  erstelltAm: CREATED,
  aktualisiertAm: UPDATED,
  ...extra,
});

async function targetCounts() {
  return {
    company: await prisma.company.count({ where: { id: { in: importedIds } } }),
    subscription: await prisma.subscription.count({ where: { companyId: { in: importedIds } } }),
    inquiry: await prisma.inquiry.count({ where: { id: { in: importedIds } } }),
    note: await prisma.note.count({ where: { id: { in: importedIds } } }),
    consent: await prisma.consent.count({ where: { id: { in: importedIds } } }),
  };
}

const importAudits = () => prisma.auditLog.count({ where: { action: 'data.imported' } });

async function removeImported() {
  await prisma.note.deleteMany({ where: { companyId: { in: importedIds } } });
  await prisma.inquiry.deleteMany({ where: { companyId: { in: importedIds } } });
  await prisma.consent.deleteMany({ where: { id: { in: importedIds } } });
  await prisma.subscription.deleteMany({ where: { companyId: { in: importedIds } } });
  await prisma.company.deleteMany({ where: { id: { in: importedIds } } });
}

describe('Import der alten SozioLog-Verwaltung', () => {
  let appExisted = false;

  beforeAll(async () => {
    await removeImported();
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${sourceName}"`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${sourceName}"`);
    for (const statement of DDL) await source.$executeRawUnsafe(statement);

    await insert('Organisation', org(ORG.pilot, {
      name: 'Beispiel e. V.', rechtsform: 'e. V.', website: 'https://beispiel.example.org',
      strasse: 'Musterweg', hausnummer: '1', plz: '12345', ort: 'Musterstadt', land: 'Deutschland',
      rechnungName: 'Beispiel Rechnung', rechnungEmail: 'rechnung@example.org',
      ansprechpartnerinName: 'Erika Beispiel', ansprechpartnerinEmail: 'erika@example.org',
      ansprechpartnerinTelefon: '000 111', ansprechpartnerinFunktion: 'Leitung',
      stellvertretungName: 'Max Muster', stellvertretungEmail: 'max@example.org',
      status: 'pilot_laufend', letzterStatuswechselAm: '2025-03-04', preisstufe: 'klein',
      abweichenderBetrag: '12.50', zahlungsweise: 'halbjaehrlich', zahlungsart: 'lastschrift',
      sepaMandatsreferenz: 'MANDAT-1', sepaMandatsdatum: '2025-01-10', iban: 'DE00 0000 0000 0000 0000 00',
      sepaMandatErteiltAm: '2025-01-10T08:09:10.000Z', sepaMandatIp: '192.0.2.1',
      aufnahmeAbgeschlossenAm: '2025-01-11', beschlussdatumPilot: '2025-01-12',
      ueberpruefungsterminAm: '2025-08-12', instanzStartAm: '2025-01-15',
      newsletterEinwilligungStatus: 'bestaetigt', herkunft: 'telefon', notizen: 'Freitext Beispiel',
      internerHinweis: 'kommt nicht ins Ziel',
    }));
    await insert('Organisation', org(ORG.zahlend, { name: 'Zweites Beispiel', status: 'zahlend', zahlungsweise: 'monatlich', zahlungsart: 'lastschrift', herkunft: 'formular' }));
    // Konflikt: monatlich ohne Lastschrift (die Verwaltung lehnt das beim Speichern ab).
    await insert('Organisation', org(ORG.beendet, { name: 'Drittes Beispiel', status: 'ueberpruefung_offen', zahlungsweise: 'monatlich', zahlungsart: 'ueberweisung', herkunft: 'veranstaltung' }));
    await insert('Organisation', org(ORG.ended, { name: 'Fünftes Beispiel', status: 'beendet' }));

    // Absichtlich NICHT in der Reihenfolge der IDs: `folge` entscheidet (b < c < a).
    await insert('Notiz', { id: NOTE.a, organisationId: ORG.pilot, datum: '2025-03-01', text: 'Notiz A', vomSystem: false, erstelltAm: CREATED, folge: 30 });
    await insert('Notiz', { id: NOTE.b, organisationId: ORG.pilot, datum: '2025-03-01', text: 'Notiz B', vomSystem: true, erstelltAm: CREATED, folge: 10 });
    await insert('Notiz', { id: NOTE.c, organisationId: ORG.zahlend, datum: '2025-03-02', text: 'Notiz C', vomSystem: false, erstelltAm: UPDATED, folge: 20 });

    await insert('Anfrage', { id: INQUIRY.pilot, organisationId: ORG.pilot, art: 'pilot', folge: 'bestaetigung_gesendet', eingegangenAm: CREATED });
    await insert('Anfrage', { id: INQUIRY.demo, organisationId: ORG.zahlend, art: 'demo', folge: null, eingegangenAm: UPDATED });

    await insert('Einwilligung', {
      id: CONSENT.full, email: 'Anna@Example.org', organisationId: ORG.pilot, status: 'bestaetigt',
      angemeldetAm: CREATED, ipBeiAnmeldung: '192.0.2.2', formulartextImWortlaut: 'Ich stimme zu (Beispieltext).',
      bestaetigtAm: UPDATED, bestaetigungsToken: 'tok-confirm', abgemeldetAm: null, abmeldeToken: 'tok-unsub',
      ipBeiBestaetigung: '192.0.2.3', quelle: 'webseite-newsletter', bestaetigungsmailAm: CREATED,
      bestaetigungsmailZaehler: 2, stillgelegtAm: null, sperrAnlass: null,
    });
    await insert('Einwilligung', { id: CONSENT.loose, email: 'lose@example.org', organisationId: null, status: 'unbestaetigt', formulartextImWortlaut: 'Text' });

    await insert('Benutzer', { id: 'b1' });
    await insert('Benutzer', { id: 'b2' });

    appExisted = (await prisma.app.findUnique({ where: { slug: 'soziolog' } })) !== null;
    await ensureApp('soziolog');
  }, 120_000);

  afterAll(async () => {
    await removeImported();
    const app = await prisma.app.findUnique({ where: { slug: 'soziolog' } });
    if (app && !appExisted) {
      await prisma.priceTier.deleteMany({ where: { appId: app.id } });
      await prisma.priceList.deleteMany({ where: { appId: app.id } });
      await prisma.app.delete({ where: { id: app.id } }).catch(() => undefined);
    }
    await source.$disconnect();
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${sourceName}"`);
    await admin.$disconnect();
  }, 60_000);

  it('Trockenlauf schreibt nichts und zählt richtig', async () => {
    const result = await runImport({ source, target: prisma, apply: false });
    expect(result.applied).toBe(false);
    expect(await targetCounts()).toEqual({ company: 0, subscription: 0, inquiry: 0, note: 0, consent: 0 });
    expect(result.tables).toEqual({
      Company: { source: 4, created: 4, existing: 0 },
      Subscription: { source: 4, created: 4, existing: 0 },
      Inquiry: { source: 2, created: 2, existing: 0 },
      Note: { source: 3, created: 3, existing: 0 },
      Consent: { source: 2, created: 2, existing: 0 },
    });
  });

  it('Bericht nennt nicht übernommene Tabellen, Fremdspalten und verlustbehaftete Status, ohne Personendaten', async () => {
    const result = await runImport({ source, target: prisma, apply: false });
    expect(result.notImported).toEqual([{ table: 'Benutzer', rows: 2 }]);
    expect(result.unmappedFields).toEqual([{ table: 'Organisation', field: 'internerHinweis', rows: 1 }]);
    expect(result.lossyStatus).toEqual([
      { id: ORG.pilot, from: 'pilot_laufend', to: 'trial' },
      { id: ORG.beendet, from: 'ueberpruefung_offen', to: 'trial' },
    ]);
    // Nichts abgeleitet: trialEndsAt/endedAt fehlen, der Bericht nennt die Abos.
    expect(result.missingDates).toEqual([
      { id: ORG.pilot, phase: 'trial', missing: 'trialEndsAt' },
      { id: ORG.zahlend, phase: 'paying', missing: 'trialEndsAt' },
      { id: ORG.beendet, phase: 'trial', missing: 'trialEndsAt' },
      { id: ORG.ended, phase: 'ended', missing: 'endedAt' },
    ]);
    expect(result.paymentConflicts).toEqual([ORG.beendet]);
    const text = formatResult(result);
    expect(text).toContain(`${ORG.zahlend}: paying`);
    expect(text).toContain('Testende/Abrechnungsbeginn fehlt');
    expect(text).toContain(`${ORG.ended}: ended`);
    expect(text).toContain('Ende nicht gesetzt');
    expect(text).toContain('monatlich ohne Lastschrift');
    expect(text).toContain('erkennt erst der echte Lauf');
    expect(text).toContain(`${ORG.pilot}: pilot_laufend -> trial`);
    expect(text).toContain('Benutzer: 2');
    expect(text).toContain('Organisation.internerHinweis: 1');
    for (const secret of ['Beispiel', 'example.org', 'kommt nicht ins Ziel', 'Notiz A']) {
      expect(text).not.toContain(secret);
    }
  });

  it('echter Lauf legt alles richtig an', async () => {
    const audits = await importAudits();
    const result = await runImport({ source, target: prisma, apply: true });
    expect(result.applied).toBe(true);
    // Genau ein Eintrag mit Zählern, ohne Personendaten.
    expect(await importAudits()).toBe(audits + 1);
    const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: 'data.imported' }, orderBy: { timestamp: 'desc' } });
    expect(entry.afterValue).toEqual({ companies: 4, subscriptions: 4, inquiries: 2, noteEntries: 3, consents: 2 });
    expect(result.tables.Company).toEqual({ source: 4, created: 4, existing: 0 });
    expect(await targetCounts()).toEqual({ company: 4, subscription: 4, inquiry: 2, note: 3, consent: 2 });

    // Company: Felder, Zeitstempel, Entschlüsselung über den erweiterten Client.
    const company = await prisma.company.findUniqueOrThrow({ where: { id: ORG.pilot } });
    expect(company).toMatchObject({
      name: 'Beispiel e. V.', legalForm: 'e. V.', street: 'Musterweg', houseNumber: '1', postalCode: '12345',
      city: 'Musterstadt', billingEmail: 'rechnung@example.org', contactName: 'Erika Beispiel',
      contactEmail: 'erika@example.org', contactRole: 'Leitung', deputyEmail: 'max@example.org',
      paymentMethod: 'direct_debit', sepaMandateReference: 'MANDAT-1', iban: 'DE00 0000 0000 0000 0000 00',
      newsletterConsentStatus: 'confirmed', source: 'phone', notes: 'Freitext Beispiel',
    });
    expect(company.createdAt.toISOString()).toBe(CREATED);
    expect(company.updatedAt.toISOString()).toBe(UPDATED);
    expect(company.sepaMandateGrantedAt?.toISOString()).toBe('2025-01-10T08:09:10.000Z');
    expect(company.sepaMandateDate?.toISOString().slice(0, 10)).toBe('2025-01-10');
    expect(company.pilotDecisionDate?.toISOString().slice(0, 10)).toBe('2025-01-12');
    expect(company.reviewDueDate?.toISOString().slice(0, 10)).toBe('2025-08-12');
    expect(company.contactEmailIdx).not.toBeNull();
    // Im Speicher liegt Chiffretext, nicht der Klartext.
    const raw = await admin.$queryRaw<{ name: string }[]>`SELECT "name" FROM "Company" WHERE "id" = ${ORG.pilot}`;
    expect(raw[0].name).not.toContain('Beispiel');

    // Subscription mit App soziolog und abgebildetem Status.
    const subscriptions = await prisma.subscription.findMany({ where: { companyId: { in: Object.values(ORG) } }, include: { app: true } });
    expect(subscriptions.every((s) => s.app.slug === 'soziolog')).toBe(true);
    const sub = subscriptions.find((s) => s.companyId === ORG.pilot)!;
    expect(sub).toMatchObject({ phase: 'trial', priceTier: 'klein', paymentInterval: 'half_yearly' });
    expect(Number(sub.customAmount)).toBe(12.5);
    expect(sub.startedAt?.toISOString().slice(0, 10)).toBe('2025-01-15');
    expect(sub.lastPhaseChangeAt?.toISOString().slice(0, 10)).toBe('2025-03-04');
    expect(sub.createdAt.toISOString()).toBe(CREATED);
    const phases = Object.fromEntries(subscriptions.map((s) => [s.companyId, s.phase]));
    expect(phases).toMatchObject({ [ORG.zahlend]: 'paying', [ORG.beendet]: 'trial', [ORG.ended]: 'ended' });
    expect(subscriptions.find((s) => s.companyId === ORG.zahlend)?.paymentInterval).toBe('monthly');
    expect((await prisma.company.findUniqueOrThrow({ where: { id: ORG.zahlend } })).paymentMethod).toBe('direct_debit');
    // Nichts abgeleitet: Testende und Ende bleiben leer.
    expect(subscriptions.every((s) => s.trialEndsAt === null && s.endedAt === null)).toBe(true);

    // Anfragen
    const inquiries = await prisma.inquiry.findMany({ where: { id: { in: Object.values(INQUIRY) } }, orderBy: { id: 'asc' } });
    expect(inquiries).toMatchObject([
      { id: INQUIRY.pilot, companyId: ORG.pilot, kind: 'trial', outcome: 'confirmation_sent' },
      { id: INQUIRY.demo, companyId: ORG.zahlend, kind: 'demo', outcome: null },
    ]);
    expect(inquiries[0].receivedAt.toISOString()).toBe(CREATED);

    // Notizen: Daten, Systemkennzeichen, Zeitstempel und alte Reihenfolge (folge 10, 20, 30).
    const notes = await prisma.note.findMany({ where: { id: { in: Object.values(NOTE) } }, orderBy: { sequence: 'asc' } });
    expect(notes.map((n) => n.id)).toEqual([NOTE.b, NOTE.c, NOTE.a]);
    expect(notes.map((n) => n.text)).toEqual(['Notiz B', 'Notiz C', 'Notiz A']);
    expect(notes.map((n) => n.bySystem)).toEqual([true, false, false]);
    expect(notes[0].date.toISOString().slice(0, 10)).toBe('2025-03-01');
    expect(notes[1].createdAt.toISOString()).toBe(UPDATED);

    // Einwilligungen: Status 1:1, Zeitpunkte, entschlüsselte Felder.
    const consent = await prisma.consent.findUniqueOrThrow({ where: { id: CONSENT.full } });
    expect(consent).toMatchObject({
      email: 'Anna@Example.org', companyId: ORG.pilot, status: 'confirmed', ipAtSubscription: '192.0.2.2',
      formText: 'Ich stimme zu (Beispieltext).', confirmationToken: 'tok-confirm', unsubscribeToken: 'tok-unsub',
      ipAtConfirmation: '192.0.2.3', origin: 'webseite-newsletter', confirmationMailCount: 2,
    });
    expect(consent.emailIdx).not.toBeNull();
    expect(consent.subscribedAt?.toISOString()).toBe(CREATED);
    expect(consent.confirmedAt?.toISOString()).toBe(UPDATED);
    expect(consent.confirmationMailAt?.toISOString()).toBe(CREATED);
    expect((await prisma.consent.findUniqueOrThrow({ where: { id: CONSENT.loose } })).status).toBe('unconfirmed');
  });

  it('zweiter echter Lauf legt nichts an', async () => {
    const before = await targetCounts();
    const audits = await importAudits();
    const result = await runImport({ source, target: prisma, apply: true });
    expect(await importAudits()).toBe(audits);
    for (const table of Object.values(result.tables)) expect(table.created).toBe(0);
    expect(result.tables.Company.existing).toBe(4);
    expect(await targetCounts()).toEqual(before);
  });

  it('Abos ohne Datum stehen auch nach dem echten Lauf in jedem weiteren Lauf im Bericht', async () => {
    const result = await runImport({ source, target: prisma, apply: false });
    expect(result.tables.Subscription).toMatchObject({ created: 0, existing: 4 });
    expect(result.missingDates).toEqual([
      { id: ORG.pilot, phase: 'trial', missing: 'trialEndsAt' },
      { id: ORG.zahlend, phase: 'paying', missing: 'trialEndsAt' },
      { id: ORG.beendet, phase: 'trial', missing: 'trialEndsAt' },
      { id: ORG.ended, phase: 'ended', missing: 'endedAt' },
    ]);
    // Wird das Datum in der Verwaltung gesetzt, fällt das Abo aus der Liste.
    await prisma.subscription.updateMany({ where: { companyId: ORG.zahlend }, data: { trialEndsAt: new Date('2026-01-01') } });
    expect((await runImport({ source, target: prisma, apply: false })).missingDates.map((m) => m.id)).toEqual([ORG.pilot, ORG.beendet, ORG.ended]);
    await prisma.subscription.updateMany({ where: { companyId: ORG.zahlend }, data: { trialEndsAt: null } });
  });

  it('ergänzt Teilfälle: Abo fehlt bei vorhandener Firma, Notiz neu bei vorhandener Firma', async () => {
    const before = await targetCounts();
    await prisma.subscription.deleteMany({ where: { companyId: ORG.ended } });
    await prisma.note.delete({ where: { id: NOTE.c } });
    const result = await runImport({ source, target: prisma, apply: true });
    expect(result.tables.Company.created).toBe(0);
    expect(result.tables.Subscription).toMatchObject({ created: 1, existing: 3 });
    expect(result.tables.Note).toMatchObject({ created: 1, existing: 2 });
    expect(result.tables.Inquiry.created).toBe(0);
    expect(await targetCounts()).toEqual(before);
  });

  it('liest die Passphrase von stdin (erste Zeile) und bricht ohne Eingabe ab', async () => {
    const input = new PassThrough();
    input.end('geheim\nzweite Zeile\n');
    await expect(readPassphrase(input)).resolves.toBe('geheim');
    const empty = new PassThrough();
    empty.end();
    await expect(readPassphrase(empty)).rejects.toThrow('Keine Passphrase auf stdin erhalten.');
  });

  it('Passphrase im Terminal: Strg-C bricht ab und gibt stdin frei', async () => {
    const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: jest.fn() });
    const write = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const result = readPassphrase(tty as never);
      tty.write('\u0003');
      await expect(result).rejects.toThrow('Abgebrochen.');
      expect(tty.listenerCount('data')).toBe(0);
      expect(tty.isPaused()).toBe(true);
      expect(tty.setRawMode).toHaveBeenLastCalledWith(false);
    } finally {
      write.mockRestore();
    }
  });

  it('Passphrase im Terminal: Backspace (\\b und DEL) löscht das letzte Zeichen', async () => {
    const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: jest.fn() });
    const write = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const result = readPassphrase(tty as never);
      tty.write('ab\bc\u007fd\r');
      await expect(result).resolves.toBe('ad');
    } finally {
      write.mockRestore();
    }
  });

  it('entsperrt den Tresor mit richtiger Passphrase; falsche meldet nur "Passphrase falsch."', async () => {
    const wrong = new PassThrough();
    wrong.end('falsche-passphrase-xyz\n');
    const failure = await unlockVault(prisma, wrong).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ImportError);
    expect((failure as ImportError).message).toBe('Passphrase falsch.');

    const right = new PassThrough();
    right.end(`${TEST_VAULT_PASSPHRASE}\n`);
    await expect(unlockVault(prisma, right)).resolves.toBeUndefined();
  });

  it('Fehler in einer Zeile (E-Mail-Konflikt) rollt alles zurück und nennt keine Personendaten', async () => {
    await insert('Organisation', org(ORG.neu, { name: 'Viertes Beispiel' }));
    await insert('Notiz', { id: ID(14), organisationId: ORG.neu, datum: '2025-04-01', text: 'Neue Notiz', vomSystem: false, erstelltAm: CREATED });
    // Dieselbe Adresse (nach Normalisierung) gibt es im Ziel schon unter anderer ID.
    await prisma.consent.create({ data: { id: ID(99), email: 'konflikt@example.org', formText: 'Text' } });
    await insert('Einwilligung', { id: CONSENT.conflict, email: 'KONFLIKT@example.org', organisationId: ORG.neu, status: 'unbestaetigt', formulartextImWortlaut: 'Text' });
    importedIds.push(ID(14), ID(99));

    const before = await targetCounts();
    const audits = await importAudits();
    const failure = await runImport({ source, target: prisma, apply: true }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ImportError);
    expect(await importAudits()).toBe(audits);
    const message = (failure as ImportError).message;
    expect(message).toContain(CONSENT.conflict);
    expect(message).not.toContain('example.org');
    expect(await prisma.company.count({ where: { id: ORG.neu } })).toBe(0);
    expect(await prisma.note.count({ where: { id: ID(14) } })).toBe(0);
    expect(await prisma.subscription.count({ where: { companyId: ORG.neu } })).toBe(0);
    expect(await targetCounts()).toEqual(before);
  });

  it('unbekannter Wert in der Quelle bricht schon den Trockenlauf ab, mit alter ID und ohne Inhalt', async () => {
    await source.$executeRawUnsafe(`ALTER TYPE "OrganisationStatus" ADD VALUE IF NOT EXISTS 'exotisch'`);
    await insert('Organisation', org(ID(6), { name: 'Sechstes Beispiel', status: 'exotisch' }));
    try {
      const failure = await runImport({ source, target: prisma, apply: false }).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ImportError);
      expect((failure as ImportError).message).toBe(`Organisation ${ID(6)}: unbekannter Wert in der Quelle.`);
      expect((failure as ImportError).message).not.toContain('exotisch');
    } finally {
      await source.$executeRawUnsafe(`DELETE FROM "Organisation" WHERE "id" = '${ID(6)}'`);
    }
  });

  it('Quell-Dublette (E-Mail nach Normalisierung gleich) bricht schon den Trockenlauf ab, ohne Adresse', async () => {
    await insert('Einwilligung', { id: ID(34), email: 'anna@example.org', organisationId: null, status: 'unbestaetigt', formulartextImWortlaut: 'Text' });
    try {
      const failure = await runImport({ source, target: prisma, apply: false }).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ImportError);
      expect((failure as ImportError).message).toBe(
        `Einwilligung ${ID(34)}: dieselbe E-Mail-Adresse wie Einwilligung ${CONSENT.full} in der Quelle (nach Normalisierung).`,
      );
    } finally {
      await source.$executeRawUnsafe(`DELETE FROM "Einwilligung" WHERE "id" = '${ID(34)}'`);
    }
  });

  it('zwei Organisationen mit derselben Kontaktadresse in der Quelle brechen den Trockenlauf mit klarer Meldung ab, ohne Adresse', async () => {
    await insert('Organisation', org(ID(8), { name: 'Achtes Beispiel', ansprechpartnerinEmail: 'ERIKA@example.org ' }));
    try {
      const failure = await runImport({ source, target: prisma, apply: false }).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ImportError);
      expect((failure as ImportError).message).toMatch(new RegExp(`^Organisation ${ID(8)}: dieselbe Kontaktadresse wie Organisation `));
      expect((failure as ImportError).message).not.toContain('example.org');
    } finally {
      await source.$executeRawUnsafe(`DELETE FROM "Organisation" WHERE "id" = '${ID(8)}'`);
    }
  });

  it('Waise (Notiz mit unbekannter Organisation) bricht beide Modi ab; Einwilligung ohne Organisation ist zulässig', async () => {
    await insert('Notiz', { id: ID(15), organisationId: ID(77), datum: '2025-04-01', text: 'Waise', vomSystem: false, erstelltAm: CREATED });
    try {
      for (const apply of [false, true]) {
        const failure = await runImport({ source, target: prisma, apply }).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(ImportError);
        expect((failure as ImportError).message).toBe(`Notiz ${ID(15)}: verweist auf eine Organisation, die in der Quelle fehlt.`);
      }
    } finally {
      await source.$executeRawUnsafe(`DELETE FROM "Notiz" WHERE "id" = '${ID(15)}'`);
    }
  });

  it('Quelle bei den Berichtsabfragen nicht lesbar: Fehler vor der Transaktion, nichts geschrieben', async () => {
    const before = await targetCounts();
    const spy = jest.spyOn(source, '$queryRaw').mockRejectedValueOnce(new Error('Verbindung weg'));
    try {
      await expect(runImport({ source, target: prisma, apply: true })).rejects.toThrow('Verbindung weg');
    } finally {
      spy.mockRestore();
    }
    expect(await targetCounts()).toEqual(before);
  });

  it('bricht ab, wenn die App soziolog fehlt', async () => {
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: 'soziolog' } });
    await prisma.app.update({ where: { id: app.id }, data: { slug: 'soziolog-pause' } });
    try {
      await expect(runImport({ source, target: prisma, apply: false })).rejects.toThrow(/"soziolog" fehlt/);
    } finally {
      await prisma.app.update({ where: { id: app.id }, data: { slug: 'soziolog' } });
    }
  });

  describe('main', () => {
    const stdin = (text = '') => {
      const input = new PassThrough();
      input.end(text);
      return input;
    };
    const env = { SOURCE_DATABASE_URL: sourceUrl.toString(), DATABASE_URL: targetUrl.toString() };
    let out: jest.SpyInstance;
    let err: jest.SpyInstance;
    const written = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0])).join('');
    beforeEach(() => {
      out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
      err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });
    afterEach(() => jest.restoreAllMocks());

    it('Trockenlauf: Exit-Code 0 und Bericht auf stdout', async () => {
      expect(await main([], env, stdin())).toBe(0);
      expect(written(out)).toContain('TROCKENLAUF');
      expect(written(err)).toBe('');
    });

    it('echter Lauf mit richtiger Passphrase: Exit-Code 0, Bericht "ECHTER LAUF"', async () => {
      // Den Konfliktfall der früheren Tests aus der Quelle nehmen, damit der Lauf durchgeht.
      await source.$executeRawUnsafe(`DELETE FROM "Einwilligung" WHERE "id" = '${CONSENT.conflict}'`);
      expect(await main(['--apply'], env, stdin(`${TEST_VAULT_PASSPHRASE}\n`))).toBe(0);
      expect(written(out)).toContain('ECHTER LAUF');
      expect(written(err)).toBe('');
      expect(await prisma.company.count({ where: { id: ORG.neu } })).toBe(1);
    });

    it('unbekanntes Argument, fehlende Quelle und Quelle gleich Ziel: Exit-Code 1, Meldung ohne URL', async () => {
      expect(await main(['--bogus'], env, stdin())).toBe(1);
      expect(written(err)).toContain('Unbekanntes Argument');

      err.mockClear();
      expect(await main([], { DATABASE_URL: env.DATABASE_URL }, stdin())).toBe(1);
      expect(written(err)).toContain('SOURCE_DATABASE_URL ist nicht gesetzt');

      err.mockClear();
      const same = 'postgresql://nutzer:geheimes-passwort@host.example/db';
      expect(await main([], { SOURCE_DATABASE_URL: same, DATABASE_URL: same }, stdin())).toBe(1);
      expect(written(err)).toContain('ist gleich DATABASE_URL');
      expect(written(err)).not.toContain('geheimes-passwort');
      expect(written(out)).toBe('');
    });

    it('echter Lauf mit falscher Passphrase: Exit-Code 1, Meldung nennt weder Passphrase noch URL', async () => {
      expect(await main(['--apply'], env, stdin('falsche-passphrase-xyz\n'))).toBe(1);
      expect(written(err)).toBe('Passphrase falsch.\n');
      expect(written(out)).toBe('');
    });

    it('echter Lauf bei gesperrtem Tresor wird abgelehnt', async () => {
      keyring.clear();
      try {
        const failure = await runImport({ source, target: prisma, apply: true }).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(ImportError);
        expect((failure as ImportError).message).toContain('Tresor ist gesperrt');
      } finally {
        await unlockTestVault(prisma);
      }
    });

    it('unbekannter Fehler: nur Name, keine Details', () => {
      const message = errorMessage(new Error('connect postgresql://nutzer:geheimes-passwort@host.example/db'));
      expect(message).toBe('Import fehlgeschlagen (Error). Es wurde nichts übernommen.');
      expect(errorMessage('Text')).toContain('unbekannt');
    });
  });
});
