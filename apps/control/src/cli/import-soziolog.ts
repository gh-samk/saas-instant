import 'reflect-metadata';
import { userInfo } from 'os';
import { createInterface } from 'readline';
import { HttpException } from '@nestjs/common';
import {
  ConsentStatus,
  InquiryKind,
  InquiryOutcome,
  PaymentInterval,
  PaymentMethod,
  Prisma,
  PrismaClient,
  Source,
  SubscriptionPhase,
} from '.prisma/control-client';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { companyContactEmailIndex, normalizeForIndex } from '../crypto/field-crypto';
import { keyring } from '../crypto/keyring';
import { PrismaService } from '../prisma/prisma.service';
import { VaultService } from '../vault/vault.service';

/**
 * Übernimmt Organisation, Anfrage, Notiz und Einwilligung aus einer
 * wiederhergestellten alten SozioLog-Verwaltungsdatenbank (SOURCE_DATABASE_URL)
 * in diese Verwaltung (DATABASE_URL), im laufenden control-Container:
 *
 *   node dist/cli/import-soziolog.js           Trockenlauf (Standard, schreibt nichts)
 *   node dist/cli/import-soziolog.js --apply   echter Lauf in EINER Transaktion
 *
 * Der echte Lauf braucht den entsperrten Tresor: die Passphrase kommt NUR über
 * stdin (Terminal: verdeckte Eingabe, sonst die erste Zeile), nie über Argumente
 * oder Umgebung, und wird nie ausgegeben. Die Quelle wird ausschließlich per
 * Roh-SQL (queryRaw) mit festen Spaltenlisten gelesen.
 *
 * Wiederholbar: die alte UUID wird zur ID im Ziel; vorhandene IDs werden
 * übersprungen. Ausgaben nennen nur alte IDs, nie Namen, Adressen oder Texte.
 */

const APP_SLUG = 'soziolog';

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

// --- Abbildungen -------------------------------------------------------------

const PHASE: Record<string, SubscriptionPhase> = {
  anfrage: 'inquiry',
  demo: 'demo',
  pilot_beschlossen: 'trial',
  pilot_laufend: 'trial',
  zahlend: 'paying',
  ueberpruefung_offen: 'trial',
  ruhend: 'paused',
  beendet: 'ended',
};
/** Status, deren Bedeutung beim Abbilden verloren geht (kommen in den Bericht). */
const LOSSY_STATUS = new Set(['pilot_beschlossen', 'pilot_laufend', 'ueberpruefung_offen']);
const INTERVAL: Record<string, PaymentInterval> = {
  jaehrlich: 'yearly',
  halbjaehrlich: 'half_yearly',
  monatlich: 'monthly',
};
const PAYMENT_METHOD: Record<string, PaymentMethod> = {
  lastschrift: 'direct_debit',
  ueberweisung: 'bank_transfer',
};
const SOURCE: Record<string, Source> = {
  formular: 'form',
  telefon: 'phone',
  empfehlung: 'referral',
  veranstaltung: 'event',
};
const CONSENT_STATUS: Record<string, ConsentStatus> = {
  unbestaetigt: 'unconfirmed',
  bestaetigt: 'confirmed',
  abgemeldet: 'unsubscribed',
  hart_abgewiesen: 'hard_bounced',
  spam_gemeldet: 'spam_reported',
};
const INQUIRY_KIND: Record<string, InquiryKind> = { demo: 'demo', pilot: 'trial' };
const INQUIRY_OUTCOME: Record<string, InquiryOutcome> = {
  zugangsdaten_gesendet: 'credentials_sent',
  bestaetigung_gesendet: 'confirmation_sent',
  bereits_ausgeloest: 'already_triggered',
  kontingent_erschoepft: 'quota_exhausted',
  versand_fehlgeschlagen: 'send_failed',
};

// Quellzeilen in der Form, wie die Roh-Abfrage sie liefert (date/timestamp als Date, numeric als Decimal,
// Enum-Spalten als Text). Die Werttypen prüft tsc beim Abbilden gegen die Prisma-Eingabetypen.
interface OrganisationRow {
  id: string;
  name: string;
  rechtsform: string | null;
  website: string | null;
  strasse: string | null;
  hausnummer: string | null;
  plz: string | null;
  ort: string | null;
  land: string | null;
  rechnungName: string | null;
  rechnungStrasse: string | null;
  rechnungHausnummer: string | null;
  rechnungPlz: string | null;
  rechnungOrt: string | null;
  rechnungLand: string | null;
  rechnungEmail: string | null;
  ansprechpartnerinName: string | null;
  ansprechpartnerinEmail: string | null;
  ansprechpartnerinTelefon: string | null;
  ansprechpartnerinFunktion: string | null;
  stellvertretungName: string | null;
  stellvertretungEmail: string | null;
  stellvertretungTelefon: string | null;
  stellvertretungFunktion: string | null;
  status: string;
  letzterStatuswechselAm: Date | null;
  preisstufe: string | null;
  abweichenderBetrag: Prisma.Decimal | null;
  zahlungsweise: string | null;
  zahlungsart: string | null;
  sepaMandatsreferenz: string | null;
  sepaMandatsdatum: Date | null;
  iban: string | null;
  bic: string | null;
  kontoinhaberin: string | null;
  sepaMandatTextImWortlaut: string | null;
  sepaMandatErteiltAm: Date | null;
  sepaMandatIp: string | null;
  aufnahmeAbgeschlossenAm: Date | null;
  aufnahmelinkVersendetAm: Date | null;
  beschlussdatumPilot: Date | null;
  ueberpruefungsterminAm: Date | null;
  ueberpruefungErledigtAm: Date | null;
  instanzStartAm: Date | null;
  newsletterEinwilligungStatus: string | null;
  herkunft: string | null;
  notizen: string | null;
  erstelltAm: Date;
  aktualisiertAm: Date;
}
interface AnfrageRow {
  id: string;
  organisationId: string;
  art: string;
  folge: string | null;
  eingegangenAm: Date;
}
interface NotizRow {
  id: string;
  organisationId: string;
  datum: Date;
  text: string;
  vomSystem: boolean;
  erstelltAm: Date;
  folge: bigint;
}
interface EinwilligungRow {
  id: string;
  email: string;
  organisationId: string | null;
  status: string;
  angemeldetAm: Date | null;
  ipBeiAnmeldung: string | null;
  formulartextImWortlaut: string;
  bestaetigtAm: Date | null;
  bestaetigungsToken: string | null;
  abgemeldetAm: Date | null;
  abmeldeToken: string | null;
  ipBeiBestaetigung: string | null;
  quelle: string | null;
  bestaetigungsmailAm: Date | null;
  bestaetigungsmailZaehler: number;
  stillgelegtAm: Date | null;
  sperrAnlass: string | null;
}

/** Die Schlüssel erzwingt tsc: genau die Felder der Zeilenform, keins mehr, keins weniger. */
const columnsOf = <T>(columns: { [K in keyof T]-?: true }): string[] => Object.keys(columns);

// Gelesen wird je Tabelle genau diese Spaltenliste; Enum-Spalten als Text.
const TABLES = {
  Organisation: {
    columns: columnsOf<OrganisationRow>({
      id: true, name: true, rechtsform: true, website: true, strasse: true, hausnummer: true, plz: true, ort: true,
      land: true, rechnungName: true, rechnungStrasse: true, rechnungHausnummer: true, rechnungPlz: true,
      rechnungOrt: true, rechnungLand: true, rechnungEmail: true, ansprechpartnerinName: true,
      ansprechpartnerinEmail: true, ansprechpartnerinTelefon: true, ansprechpartnerinFunktion: true,
      stellvertretungName: true, stellvertretungEmail: true, stellvertretungTelefon: true,
      stellvertretungFunktion: true, status: true, letzterStatuswechselAm: true, preisstufe: true,
      abweichenderBetrag: true, zahlungsweise: true, zahlungsart: true, sepaMandatsreferenz: true,
      sepaMandatsdatum: true, iban: true, bic: true, kontoinhaberin: true, sepaMandatTextImWortlaut: true,
      sepaMandatErteiltAm: true, sepaMandatIp: true, aufnahmeAbgeschlossenAm: true, aufnahmelinkVersendetAm: true,
      beschlussdatumPilot: true, ueberpruefungsterminAm: true, ueberpruefungErledigtAm: true, instanzStartAm: true,
      newsletterEinwilligungStatus: true, herkunft: true, notizen: true, erstelltAm: true, aktualisiertAm: true,
    }),
    enums: ['status', 'zahlungsweise', 'zahlungsart', 'newsletterEinwilligungStatus', 'herkunft'],
  },
  Anfrage: {
    columns: columnsOf<AnfrageRow>({ id: true, organisationId: true, art: true, folge: true, eingegangenAm: true }),
    enums: ['art', 'folge'],
  },
  Notiz: {
    columns: columnsOf<NotizRow>({
      id: true, organisationId: true, datum: true, text: true, vomSystem: true, erstelltAm: true, folge: true,
    }),
    enums: [] as string[],
  },
  Einwilligung: {
    columns: columnsOf<EinwilligungRow>({
      id: true, email: true, organisationId: true, status: true, angemeldetAm: true, ipBeiAnmeldung: true,
      formulartextImWortlaut: true, bestaetigtAm: true, bestaetigungsToken: true, abgemeldetAm: true,
      abmeldeToken: true, ipBeiBestaetigung: true, quelle: true, bestaetigungsmailAm: true,
      bestaetigungsmailZaehler: true, stillgelegtAm: true, sperrAnlass: true,
    }),
    enums: ['status'],
  },
};
type SourceTable = keyof typeof TABLES;

/** Tabellen der alten Verwaltung, die bewusst nicht übernommen werden. */
const NOT_IMPORTED = [
  'Benutzer',
  'AuditLog',
  'AbgleichLauf',
  'MailVersand',
  'Geraet',
  'Passkey',
  'Wiederherstellungscode',
  'EmailAnmeldecode',
  'NotfallRegistrierung',
  'Funktionsschalter',
  'Instanz',
  'InstanzVorschau',
  'AufnahmeZugang',
  'Rechnung',
] as const;

// --- Ergebnis ----------------------------------------------------------------

export interface TableCount {
  source: number;
  created: number;
  existing: number;
}

export interface ImportResult {
  applied: boolean;
  tables: Record<'Company' | 'Subscription' | 'Inquiry' | 'Note' | 'Consent', TableCount>;
  notImported: { table: string; rows: number }[];
  unmappedFields: { table: string; field: string; rows: number }[];
  lossyStatus: { id: string; from: string; to: string }[];
  /** Abos (alte Organisations-ID) in Phase paying/trial ohne trialEndsAt bzw. ended ohne endedAt. */
  missingDates: { id: string; phase: string; missing: 'trialEndsAt' | 'endedAt' }[];
  /** Organisationen (alte ID) mit Zahlungsweise monatlich ohne Lastschrift; der Wert wird unverändert übernommen. */
  paymentConflicts: string[];
}

// --- Lesen der Quelle --------------------------------------------------------

const IDENTIFIER = /^[A-Za-z0-9_]+$/;

/** Bezeichner stammen aus festen Listen oder dem Katalog der Quelle; trotzdem geprüft. */
function ident(name: string): Prisma.Sql {
  if (!IDENTIFIER.test(name)) throw new ImportError(`Ungültiger Bezeichner in der Quelle: ${name}`);
  return Prisma.raw(`"${name}"`);
}

async function readTable<T>(source: PrismaClient, table: SourceTable): Promise<T[]> {
  const { columns, enums } = TABLES[table];
  const select = Prisma.join(
    [...new Set<string>(columns)].map((c) =>
      (enums as readonly string[]).includes(c)
        ? Prisma.sql`${ident(c)}::text AS ${ident(c)}`
        : ident(c),
    ),
  );
  const order = table === 'Notiz' ? ident('folge') : ident('id');
  try {
    return await source.$queryRaw<T[]>`SELECT ${select} FROM ${ident(table)} ORDER BY ${order}`;
  } catch {
    throw new ImportError(
      `Quelltabelle ${table} nicht lesbar (fehlt sie, oder passt eine Spalte nicht zum erwarteten Stand?).`,
    );
  }
}

async function tableExists(source: PrismaClient, table: string): Promise<boolean> {
  const rows = await source.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass(${`"${table}"`}) IS NOT NULL AS found`;
  return rows[0]?.found === true;
}

async function countRows(source: PrismaClient, table: string): Promise<number> {
  const rows = await source.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ${ident(table)}`;
  return rows[0]?.n ?? 0;
}

/** Spalten der vier Quelltabellen, die dieses Skript nicht kennt, samt Zeilen mit Wert. */
async function unmappedFields(source: PrismaClient): Promise<ImportResult['unmappedFields']> {
  const found: ImportResult['unmappedFields'] = [];
  for (const table of Object.keys(TABLES) as SourceTable[]) {
    const known = new Set<string>(TABLES[table].columns);
    // Katalog der QUELLE (nicht des Ziel-Schemas); als Prisma.sql übergeben, weil
    // contract/raw-sql-schema.spec.ts rohes SQL nur gegen das Ziel-Schema prüft.
    const columns = await source.$queryRaw<{ column_name: string }[]>(Prisma.sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ${table}
      ORDER BY ordinal_position`);
    for (const { column_name: field } of columns) {
      if (known.has(field)) continue;
      const rows = await source.$queryRaw<{ n: number }[]>`
        SELECT count(${ident(field)})::int AS n FROM ${ident(table)}`;
      found.push({ table, field, rows: rows[0]?.n ?? 0 });
    }
  }
  return found;
}

// --- Abbilden und Schreiben --------------------------------------------------

function mapped<T extends string>(table: string, id: string, map: Record<string, T>, value: string): T {
  const target = map[value];
  if (target === undefined) throw new ImportError(`${table} ${id}: unbekannter Wert in der Quelle.`);
  return target;
}

/** Wie `mapped`, aber ein fehlender Wert bleibt null. */
function mappedOrNull<T extends string>(table: string, id: string, map: Record<string, T>, value: string | null): T | null {
  return value === null ? null : mapped(table, id, map, value);
}

// Je Feld ausgeschrieben: tsc prüft Feldnamen UND Werttypen gegen die Prisma-Eingabetypen.
const companyData = (o: OrganisationRow): Prisma.CompanyUncheckedCreateInput => ({
  id: o.id,
  name: o.name,
  legalForm: o.rechtsform,
  website: o.website,
  street: o.strasse,
  houseNumber: o.hausnummer,
  postalCode: o.plz,
  city: o.ort,
  country: o.land,
  billingName: o.rechnungName,
  billingStreet: o.rechnungStrasse,
  billingHouseNumber: o.rechnungHausnummer,
  billingPostalCode: o.rechnungPlz,
  billingCity: o.rechnungOrt,
  billingCountry: o.rechnungLand,
  billingEmail: o.rechnungEmail,
  contactName: o.ansprechpartnerinName,
  contactEmail: o.ansprechpartnerinEmail,
  contactPhone: o.ansprechpartnerinTelefon,
  contactRole: o.ansprechpartnerinFunktion,
  deputyName: o.stellvertretungName,
  deputyEmail: o.stellvertretungEmail,
  deputyPhone: o.stellvertretungTelefon,
  deputyRole: o.stellvertretungFunktion,
  paymentMethod: mappedOrNull('Organisation', o.id, PAYMENT_METHOD, o.zahlungsart),
  sepaMandateReference: o.sepaMandatsreferenz,
  sepaMandateDate: o.sepaMandatsdatum,
  iban: o.iban,
  bic: o.bic,
  accountHolder: o.kontoinhaberin,
  sepaMandateText: o.sepaMandatTextImWortlaut,
  sepaMandateGrantedAt: o.sepaMandatErteiltAm,
  sepaMandateIp: o.sepaMandatIp,
  intakeCompletedAt: o.aufnahmeAbgeschlossenAm,
  intakeLinkSentAt: o.aufnahmelinkVersendetAm,
  pilotDecisionDate: o.beschlussdatumPilot,
  reviewDueDate: o.ueberpruefungsterminAm,
  reviewDoneAt: o.ueberpruefungErledigtAm,
  newsletterConsentStatus: mappedOrNull('Organisation', o.id, CONSENT_STATUS, o.newsletterEinwilligungStatus),
  source: mappedOrNull('Organisation', o.id, SOURCE, o.herkunft),
  notes: o.notizen,
  createdAt: o.erstelltAm,
  updatedAt: o.aktualisiertAm,
});

const subscriptionData = (o: OrganisationRow, appId: string): Prisma.SubscriptionUncheckedCreateInput => ({
  companyId: o.id,
  appId,
  phase: mapped('Organisation', o.id, PHASE, o.status),
  startedAt: o.instanzStartAm,
  priceTier: o.preisstufe,
  customAmount: o.abweichenderBetrag,
  paymentInterval: mappedOrNull('Organisation', o.id, INTERVAL, o.zahlungsweise),
  lastPhaseChangeAt: o.letzterStatuswechselAm,
  createdAt: o.erstelltAm,
  updatedAt: o.aktualisiertAm,
});

const consentData = (e: EinwilligungRow): Prisma.ConsentUncheckedCreateInput => ({
  id: e.id,
  email: e.email,
  companyId: e.organisationId,
  status: mapped('Einwilligung', e.id, CONSENT_STATUS, e.status),
  subscribedAt: e.angemeldetAm,
  ipAtSubscription: e.ipBeiAnmeldung,
  formText: e.formulartextImWortlaut,
  confirmedAt: e.bestaetigtAm,
  confirmationToken: e.bestaetigungsToken,
  unsubscribedAt: e.abgemeldetAm,
  unsubscribeToken: e.abmeldeToken,
  ipAtConfirmation: e.ipBeiBestaetigung,
  origin: e.quelle,
  confirmationMailAt: e.bestaetigungsmailAm,
  confirmationMailCount: e.bestaetigungsmailZaehler,
  deactivatedAt: e.stillgelegtAm,
  blockReason: e.sperrAnlass,
});

const noteData = (n: NotizRow): Prisma.NoteUncheckedCreateInput => ({
  id: n.id,
  companyId: n.organisationId,
  date: n.datum,
  text: n.text,
  bySystem: n.vomSystem,
  createdAt: n.erstelltAm,
});

const inquiryData = (a: AnfrageRow): Prisma.InquiryUncheckedCreateInput => ({
  id: a.id,
  companyId: a.organisationId,
  kind: mapped('Anfrage', a.id, INQUIRY_KIND, a.art),
  outcome: mappedOrNull('Anfrage', a.id, INQUIRY_OUTCOME, a.folge),
  receivedAt: a.eingegangenAm,
});

/** Fehler einer Zeile ohne Prisma-Meldung (die kann Werte enthalten): nur Tabelle, alte ID, Fehlercode. */
async function put(table: string, id: string, write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (error) {
    const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : error instanceof Error ? error.name : 'unbekannt';
    const hint = code === 'P2002' ? ' (Eindeutigkeit gegen das Ziel verletzt, z. B. E-Mail-Adresse oder Token)' : '';
    throw new ImportError(`${table} ${id}: Schreiben fehlgeschlagen, Code ${code}${hint}.`);
  }
}

async function existingIds(find: (ids: string[]) => Promise<{ id: string }[]>, rows: { id: string }[]): Promise<Set<string>> {
  // shortcut: ein IN über alle IDs; Postgres erlaubt 32767 Bind-Parameter je Abfrage, bei mehr Zeilen schlägt der Lauf
  // fehl (nichts geschrieben); Blockbildung ist nicht umgesetzt und die Grenze nicht getestet. Die alte Verwaltung hat
  // weit weniger Zeilen.
  return new Set((await find(rows.map((r) => r.id))).map((r) => r.id));
}

/** Nur die Tabellen, die der Import liest und schreibt; der Transaktionsclient hat sie ebenso. */
type ImportDb = Pick<PrismaService, 'app' | 'company' | 'subscription' | 'inquiry' | 'note' | 'consent'>;

const cliActor = () => `cli:${userInfo().username}`;

async function importAll(
  source: PrismaClient,
  db: ImportDb,
  apply: boolean,
  audit: (counts: Record<string, number>) => Promise<void>,
): Promise<Omit<ImportResult, 'notImported' | 'unmappedFields' | 'applied'>> {
  const app = await db.app.findUnique({ where: { slug: APP_SLUG }, select: { id: true } });
  if (!app) {
    throw new ImportError(`Die App "${APP_SLUG}" fehlt in dieser Verwaltung. Bitte zuerst anlegen (Apps), dann erneut starten.`);
  }

  const orgs = await readTable<OrganisationRow>(source, 'Organisation');
  const inquiries = await readTable<AnfrageRow>(source, 'Anfrage');
  const notes = await readTable<NotizRow>(source, 'Notiz');
  const consents = await readTable<EinwilligungRow>(source, 'Einwilligung');

  // Quell-Prüfungen in BEIDEN Modi, damit der Trockenlauf hält, was der echte Lauf einhält. Abbruch statt
  // Überspringen: Einwilligungen sind Nachweise. Nur alte IDs in der Meldung. Token (bestaetigungsToken/abmeldeToken)
  // sind in der alten Verwaltung @unique, Dubletten sind in der Quelle also nicht möglich und werden nicht geprüft.
  const orgIds = new Set(orgs.map((o) => o.id));
  for (const [table, rows] of [['Anfrage', inquiries], ['Notiz', notes], ['Einwilligung', consents]] as const) {
    for (const r of rows) {
      if (r.organisationId !== null && !orgIds.has(r.organisationId)) {
        throw new ImportError(`${table} ${r.id}: verweist auf eine Organisation, die in der Quelle fehlt.`);
      }
    }
  }
  const firstByEmail = new Map<string, string>();
  for (const c of consents) {
    const key = normalizeForIndex(c.email);
    const first = firstByEmail.get(key);
    if (first !== undefined) {
      throw new ImportError(`Einwilligung ${c.id}: dieselbe E-Mail-Adresse wie Einwilligung ${first} in der Quelle (nach Normalisierung).`);
    }
    firstByEmail.set(key, c.id);
  }

  // Eine Kontaktadresse gehört in dieser Verwaltung zu genau einer Organisation (eindeutiger Index). Dubletten werden vorab
  // gemeldet, in BEIDEN Modi und mit alten IDs, statt mitten im Schreiben an der Eindeutigkeit zu scheitern.
  const orgByEmail = new Map<string, string>();
  for (const o of orgs) {
    const key = normalizeForIndex(o.ansprechpartnerinEmail ?? '');
    if (key === '') continue;
    const first = orgByEmail.get(key);
    if (first !== undefined) {
      throw new ImportError(`Organisation ${o.id}: dieselbe Kontaktadresse wie Organisation ${first} in der Quelle (nach Normalisierung). Bitte in der Quelle bereinigen.`);
    }
    orgByEmail.set(key, o.id);
  }
  const alreadyThere = await db.company.findMany({
    where: { id: { in: orgs.map((o) => o.id) } },
    select: { id: true },
  });
  const known = new Set(alreadyThere.map((c) => c.id));
  for (const o of orgs) {
    if (known.has(o.id) || (o.ansprechpartnerinEmail ?? '').trim() === '') continue;
    const taken = await db.company.findFirst({ where: { contactEmailIdx: companyContactEmailIndex(o.ansprechpartnerinEmail ?? '') }, select: { id: true } });
    if (taken !== null) {
      throw new ImportError(`Organisation ${o.id}: ihre Kontaktadresse gehört in dieser Verwaltung schon einer anderen Organisation. Bitte vorab klären.`);
    }
  }

  const lossyStatus = orgs
    .filter((o) => LOSSY_STATUS.has(o.status))
    .map((o) => ({ id: o.id, from: o.status, to: PHASE[o.status] }));

  const have = {
    Company: await existingIds((id) => db.company.findMany({ where: { id: { in: id } }, select: { id: true } }), orgs),
    Inquiry: await existingIds((id) => db.inquiry.findMany({ where: { id: { in: id } }, select: { id: true } }), inquiries),
    Note: await existingIds((id) => db.note.findMany({ where: { id: { in: id } }, select: { id: true } }), notes),
    Consent: await existingIds((id) => db.consent.findMany({ where: { id: { in: id } }, select: { id: true } }), consents),
  };
  const subscriptions = new Map(
    (
      await db.subscription.findMany({
        where: { appId: app.id, companyId: { in: orgs.map((o) => o.id) } },
        select: { companyId: true, phase: true, trialEndsAt: true, endedAt: true },
      })
    ).map((s) => [s.companyId, s]),
  );

  const todo = {
    Company: orgs.filter((r) => !have.Company.has(r.id)),
    Subscription: orgs.filter((r) => !subscriptions.has(r.id)),
    Inquiry: inquiries.filter((r) => !have.Inquiry.has(r.id)),
    Note: notes.filter((r) => !have.Note.has(r.id)),
    Consent: consents.filter((r) => !have.Consent.has(r.id)),
  };

  // Abbildung in BEIDEN Modi: ein unbekannter Wert in der Quelle bricht auch den Trockenlauf ab (ImportError mit
  // alter ID, ohne Inhalt); nur das Schreiben hängt an `apply`. Die Berechnung liegt bewusst außerhalb von put(),
  // damit dessen Meldung nur Prisma-Fehler betrifft.
  const data = {
    Company: todo.Company.map((r) => ({ id: r.id, data: companyData(r) })),
    Subscription: todo.Subscription.map((r) => ({ id: r.id, data: subscriptionData(r, app.id) })),
    Inquiry: todo.Inquiry.map((r) => ({ id: r.id, data: inquiryData(r) })),
    Note: todo.Note.map((r) => ({ id: r.id, data: noteData(r) })),
    Consent: todo.Consent.map((r) => ({ id: r.id, data: consentData(r) })),
  };

  // Nichts ableiten: trialEndsAt/endedAt bleiben null. Der Bericht nennt aus dem ZIELZUSTAND, was dadurch nicht
  // greift: bestehende Abos mit ihrer Phase und ihren Daten, neu anzulegende mit der abgebildeten Phase und null.
  // So zeigt jeder Lauf dieselbe Liste, solange die Daten fehlen.
  const missingDates = orgs.flatMap((o): ImportResult['missingDates'] => {
    const sub = subscriptions.get(o.id);
    const phase = sub?.phase ?? PHASE[o.status];
    if (phase === 'paying' || phase === 'trial') return sub?.trialEndsAt ? [] : [{ id: o.id, phase, missing: 'trialEndsAt' }];
    return phase === 'ended' && !sub?.endedAt ? [{ id: o.id, phase, missing: 'endedAt' }] : [];
  });
  const paymentConflicts = orgs
    .filter((o) => o.zahlungsweise === 'monatlich' && o.zahlungsart === 'ueberweisung')
    .map((o) => o.id);

  if (apply) {
    // Reihenfolge: Firmen vor allem, was an ihnen hängt; Notizen nach `folge`, damit `Note.sequence` beim ersten
    // vollständigen Lauf die alte Reihenfolge behält (`sequence` zählt in Einfügereihenfolge; später Nachgelieferte
    // kommen hinten).
    for (const r of data.Company) await put('Organisation', r.id, () => db.company.create({ data: r.data }));
    for (const r of data.Subscription) await put('Organisation', r.id, () => db.subscription.create({ data: r.data }));
    for (const r of data.Inquiry) await put('Anfrage', r.id, () => db.inquiry.create({ data: r.data }));
    for (const r of data.Note) await put('Notiz', r.id, () => db.note.create({ data: r.data }));
    for (const r of data.Consent) await put('Einwilligung', r.id, () => db.consent.create({ data: r.data }));
    // Ein Eintrag je Lauf mit Zählern, in der Transaktion; ohne neue Zeilen (Wiederholung) kein Eintrag. Zählernamen
    // meiden die Schwärzungsliste des Audit-Logs (z. B. "notes").
    const created = {
      companies: data.Company.length,
      subscriptions: data.Subscription.length,
      inquiries: data.Inquiry.length,
      noteEntries: data.Note.length,
      consents: data.Consent.length,
    };
    if (Object.values(created).some((n) => n > 0)) {
      await audit(created);
    }
  }

  const count = (all: unknown[], created: unknown[]): TableCount => ({
    source: all.length,
    created: created.length,
    existing: all.length - created.length,
  });
  return {
    tables: {
      Company: count(orgs, todo.Company),
      Subscription: count(orgs, todo.Subscription),
      Inquiry: count(inquiries, todo.Inquiry),
      Note: count(notes, todo.Note),
      Consent: count(consents, todo.Consent),
    },
    lossyStatus,
    missingDates,
    paymentConflicts,
  };
}

/**
 * Trockenlauf (`apply: false`) oder echter Lauf. Der echte Lauf schreibt in EINER
 * Transaktion über den erweiterten Client (verschlüsselt die Felder) und setzt
 * den entsperrten Tresor voraus; jeder Fehler rollt alles zurück.
 */
export async function runImport(options: {
  source: PrismaClient;
  target: PrismaService;
  apply: boolean;
}): Promise<ImportResult> {
  const { source, target, apply } = options;
  if (apply && !keyring.unlocked) {
    throw new ImportError('Der Tresor ist gesperrt; der echte Lauf braucht den entsperrten Tresor.');
  }
  // Schreibfreie Quellabfragen VOR der Transaktion: nach dem Commit darf nichts mehr fehlschlagen, sonst meldete
  // main() "nichts übernommen", obwohl alles geschrieben ist.
  const notImported: ImportResult['notImported'] = [];
  for (const table of NOT_IMPORTED) {
    if (await tableExists(source, table)) notImported.push({ table, rows: await countRows(source, table) });
  }
  const unmapped = await unmappedFields(source);
  const core = apply
    ? await target.$transaction(
        (tx) =>
          importAll(source, tx, true, (counts) =>
            new AuditService(target).log(
              { userId: null, actor: cliActor(), action: AUDIT_ACTION.dataImported, objectType: 'Import', afterValue: counts },
              tx,
            ),
          ),
        {
          maxWait: 60_000,
          timeout: 30 * 60_000,
        },
      )
    : await importAll(source, target, false, async () => undefined);
  return { applied: apply, ...core, notImported, unmappedFields: unmapped };
}

export function formatResult(result: ImportResult): string {
  const lines = [result.applied ? 'ECHTER LAUF (alles in einer Transaktion, abgeschlossen)' : 'TROCKENLAUF (es wurde nichts geschrieben)', ''];
  lines.push('Tabelle         Quelle  neu  vorhanden');
  for (const [name, c] of Object.entries(result.tables)) {
    lines.push(`${name.padEnd(14)}  ${String(c.source).padStart(6)}  ${String(c.created).padStart(3)}  ${String(c.existing).padStart(9)}`);
  }
  lines.push('', 'Nicht übernommene Tabellen (Zeilen in der Quelle):');
  lines.push(...(result.notImported.length ? result.notImported.map((t) => `  ${t.table}: ${t.rows}`) : ['  (keine vorhanden)']));
  lines.push('', 'Quellfelder ohne Ziel (Zeilen mit Wert):');
  lines.push(...(result.unmappedFields.length ? result.unmappedFields.map((f) => `  ${f.table}.${f.field}: ${f.rows}`) : ['  (keine)']));
  lines.push('', 'Verlustbehaftet abgebildete Status (alte ID: alter Status -> neue Phase):');
  lines.push(...(result.lossyStatus.length ? result.lossyStatus.map((s) => `  ${s.id}: ${s.from} -> ${s.to}`) : ['  (keine)']));
  lines.push('', 'Abos ohne Datum, das die Verwaltung braucht (alte Organisations-ID, Phase):');
  const missing = result.missingDates;
  const section = (title: string, rows: string[]) => rows.length && lines.push(`  ${title}`, ...rows);
  section(
    'Testende/Abrechnungsbeginn fehlt - keine Rechnungsaufgabe, kein Phasenübergang, keine Erinnerung, bis es in der Verwaltung gesetzt ist:',
    missing.filter((m) => m.missing === 'trialEndsAt').map((m) => `    ${m.id}: ${m.phase}`),
  );
  section(
    'Ende nicht gesetzt - Aufbewahrungs-/Löschlauf (purge) greift nicht:',
    missing.filter((m) => m.missing === 'endedAt').map((m) => `    ${m.id}: ${m.phase}`),
  );
  if (!missing.length) lines.push('  (keine)');
  lines.push('', 'Konflikt "monatlich ohne Lastschrift" (Wert unverändert übernommen; die Verwaltung lehnt diese Kombination beim Speichern ab):');
  lines.push(...(result.paymentConflicts.length ? result.paymentConflicts.map((id) => `  ${id}`) : ['  (keine)']));
  if (!result.applied) {
    lines.push('', 'Hinweis: E-Mail-Konflikte bei Einwilligungen (Adresse im Ziel schon unter anderer ID) erkennt erst der echte Lauf; er bricht dann ab und rollt zurück.');
  }
  return lines.join('\n') + '\n';
}

// --- Aufruf ------------------------------------------------------------------

/** Liest die Passphrase von stdin: im Terminal verdeckt, sonst die erste Zeile. */
export function readPassphrase(stdin: NodeJS.ReadStream | NodeJS.ReadableStream = process.stdin): Promise<string> {
  return new Promise((resolve, reject) => {
    if ('isTTY' in stdin && stdin.isTTY) {
      process.stderr.write('Tresor-Passphrase: ');
      let typed = '';
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === '\r' || ch === '\n' || ch === '\u0004') {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.off('data', onData);
            process.stderr.write('\n');
            return resolve(typed);
          }
          if (ch === '\u0003') {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.off('data', onData);
            return reject(new ImportError('Abgebrochen.'));
          }
          typed = ch === '\u007f' || ch === '\b' ? typed.slice(0, -1) : typed + ch;
        }
      };
      stdin.on('data', onData);
    } else {
      const lines = createInterface({ input: stdin });
      lines.once('line', (line) => {
        resolve(line); // vor close(): das feuert 'close' sofort und würde sonst zuerst ablehnen
        lines.close();
      });
      lines.once('close', () => reject(new ImportError('Keine Passphrase auf stdin erhalten.')));
    }
  });
}

/** Entsperrt den Tresor mit der Passphrase von `input`; Meldungen nennen die Passphrase nie. */
export async function unlockVault(target: PrismaService, input?: NodeJS.ReadableStream): Promise<void> {
  const vault = new VaultService(target, new AuditService(target));
  if (!(await vault.isInitialized())) throw new ImportError('Der Tresor ist noch nicht eingerichtet.');
  const passphrase = await readPassphrase(input);
  await vault.unlock(passphrase, { userId: null, actor: cliActor() }, 'cli').catch((error: unknown) => {
    if (error instanceof HttpException) {
      throw new ImportError(
        error.getStatus() === 401
          ? 'Passphrase falsch.'
          : error.getStatus() === 429
            ? 'Tresor nicht entsperrt (zu viele Fehlversuche).'
            : `Tresor nicht entsperrt (Status ${error.getStatus()}).`,
      );
    }
    throw error;
  });
}

/** Meldung für die Ausgabe: nur die eigene Meldung; Prisma-Fehler können Werte der Zeile oder die URL enthalten. */
export function errorMessage(error: unknown): string {
  return error instanceof ImportError
    ? error.message
    : `Import fehlgeschlagen (${error instanceof Error ? error.name : 'unbekannt'}). Es wurde nichts übernommen.`;
}

/** Gibt den Exit-Code zurück (0 = ok, 1 = Fehler); Bericht auf stdout, Fehler auf stderr. */
export async function main(
  args: string[],
  env: Record<string, string | undefined>,
  stdin: NodeJS.ReadableStream,
): Promise<number> {
  const apply = args.includes('--apply');
  let target: PrismaService | undefined;
  let source: PrismaClient | undefined;
  try {
    if (args.some((a) => a !== '--apply')) {
      throw new ImportError('Unbekanntes Argument. Erlaubt ist nur --apply (ohne: Trockenlauf).');
    }
    const sourceUrl = env['SOURCE_DATABASE_URL'];
    if (!sourceUrl) throw new ImportError('SOURCE_DATABASE_URL ist nicht gesetzt.');
    // shortcut: nur Stringvergleich; dieselbe DB in anderer Schreibweise (localhost statt 127.0.0.1) fällt nicht auf. Harmlos,
    // weil die Quelle nur gelesen wird und die Quelltabellen im Ziel fehlen (Lesefehler). Bei Bedarf URLs normalisieren.
    if (sourceUrl === env['DATABASE_URL']) {
      throw new ImportError('SOURCE_DATABASE_URL ist gleich DATABASE_URL, zeigt also auf die Datenbank der Verwaltung selbst (Name der Hilfsdatenbank in der URL prüfen).');
    }
    target = new PrismaService();
    source = new PrismaClient({ datasources: { db: { url: sourceUrl } } });
    if (apply) await unlockVault(target, stdin);
    process.stdout.write(formatResult(await runImport({ source, target, apply })));
    return 0;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return 1;
  } finally {
    await source?.$disconnect();
    await target?.$disconnect();
  }
}

if (require.main === module) {
  void main(process.argv.slice(2), process.env, process.stdin).then((code) => {
    process.exitCode = code;
  });
}
