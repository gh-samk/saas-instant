/**
 * DER GEMEINSAME DATENSATZ EINER ORGANISATION, Vertragsversion 1.
 *
 * Eine Quelle für beide Seiten des Instanz-Vertrags: SaaS-Instant (Drehscheibe) und jede angebundene App.
 * Das JSON-Schema für Dritte steht in `docs/contract/organisation.v1.json`; ein Test hält es gegen diese Liste.
 *
 * Feldnamen sind englisch und fest. Ein Feld heißt in dieser Datei `gruppe.name` („Pfad"); im JSON ist der Pfad die
 * Verschachtelung. Leere Zeichenketten gibt es nicht: leer ist `null`.
 */

export const ORGANISATION_SCHEMA_VERSION = 1;

/** Pflichtfeld des Vertrags; alles andere ist optional. */
export const ORGANISATION_REQUIRED = 'contact.email';

export type PaymentMethodValue = 'direct_debit' | 'bank_transfer';

export interface OrganisationField {
  /** Pfad im Dokument. */
  path: string;
  /** Spalte an der Organisation in SaaS-Instant. */
  column: string;
  /**
   * Felder derselben Einheit werden NUR GEMEINSAM abgeglichen: Eine neue IBAN heißt ein neues Mandat, ein halb
   * übernommenes Mandat (IBAN der einen, Wortlaut der anderen Seite) wäre ein falscher Nachweis.
   */
  unit?: 'mandate';
  kind: 'text' | 'email' | 'iban' | 'method' | 'datetime' | 'day';
}

const text = (path: string, column: string, kind: OrganisationField['kind'] = 'text', unit?: 'mandate'): OrganisationField =>
  unit ? { path, column, kind, unit } : { path, column, kind };

export const ORGANISATION_FIELDS: readonly OrganisationField[] = [
  text('organisation.name', 'name'),
  text('organisation.legalForm', 'legalForm'),
  text('organisation.website', 'website'),
  text('organisation.vatId', 'vatId'),
  text('address.street', 'street'),
  text('address.houseNumber', 'houseNumber'),
  text('address.postalCode', 'postalCode'),
  text('address.city', 'city'),
  text('address.country', 'country'),
  text('billing.name', 'billingName'),
  text('billing.street', 'billingStreet'),
  text('billing.houseNumber', 'billingHouseNumber'),
  text('billing.postalCode', 'billingPostalCode'),
  text('billing.city', 'billingCity'),
  text('billing.country', 'billingCountry'),
  text('billing.email', 'billingEmail', 'email'),
  text('contact.name', 'contactName'),
  text('contact.email', 'contactEmail', 'email'),
  text('contact.phone', 'contactPhone'),
  text('contact.role', 'contactRole'),
  text('deputy.name', 'deputyName'),
  text('deputy.email', 'deputyEmail', 'email'),
  text('deputy.phone', 'deputyPhone'),
  text('deputy.role', 'deputyRole'),
  text('payment.method', 'paymentMethod', 'method'),
  text('payment.accountHolder', 'accountHolder', 'text', 'mandate'),
  text('payment.iban', 'iban', 'iban', 'mandate'),
  text('payment.bic', 'bic', 'text', 'mandate'),
  text('payment.mandate.reference', 'sepaMandateReference', 'text', 'mandate'),
  text('payment.mandate.text', 'sepaMandateText', 'text', 'mandate'),
  text('payment.mandate.grantedAt', 'sepaMandateGrantedAt', 'datetime', 'mandate'),
  text('payment.mandate.ip', 'sepaMandateIp', 'text', 'mandate'),
  text('payment.mandate.signedOn', 'sepaMandateDate', 'day', 'mandate'),
];

/** Der Datensatz als flache Abbildung Pfad → Wert. Die IBAN steht darin IMMER maskiert (`payment.iban`). */
export type Flat = Record<string, string | null>;

export interface OrganisationMeta {
  /** Wer zuletzt geändert hat (Name, Rolle in der Instanz); `null` = unbekannt. */
  changedBy: { name: string | null; role: string | null } | null;
  /** Zeitpunkt der letzten Änderung (ISO 8601, UTC); `null` = unbekannt. */
  changedAt: string | null;
  /** Nur SaaS-Instant → App: welche weiteren Apps die Organisation nutzt (Slugs). */
  otherApps?: string[];
}

export interface OrganisationDocument {
  schemaVersion: 1;
  organisation: Record<string, string | null>;
  address: Record<string, string | null>;
  billing: Record<string, string | null>;
  contact: Record<string, string | null>;
  deputy: Record<string, string | null>;
  payment: {
    method: PaymentMethodValue | null;
    accountHolder: string | null;
    /** NUR App → SaaS-Instant. In einem `PUT` steht sie nie. */
    iban?: string | null;
    /** Immer: `••••1234`. */
    ibanMasked?: string | null;
    bic: string | null;
    mandate: Record<string, string | null>;
  };
  /** Nur SaaS-Instant → App: Gläubigerdaten des Betreibers; fehlt ohne Betreiber (dann kein lastschriftfähiger Zahlungsbereich). */
  creditor?: { name: string | null; id: string | null; mandateText: string | null } | null;
  meta: OrganisationMeta;
}

const MAX_TEXT = 500;
const MAX_LONG = 4000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Gibt es den Kalendertag am Anfang (`JJJJ-MM-TT`) wirklich? (`2026-02-30` und `2026-13-01` nicht.) */
function realDay(value: string): boolean {
  const [y, m, d] = value.slice(0, 10).split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Zeichenkette ohne Leerraum an den Rändern, leer = `null`. */
export function normalizeValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/** `••••1234` — die einzige Form, in der eine IBAN je an eine andere Instanz oder einen Bildschirm geht. */
export function maskIban(iban: string | null | undefined): string | null {
  const clean = (iban ?? '').replace(/\s+/g, '').toUpperCase();
  return clean.length < 8 ? null : `••••${clean.slice(-4)}`;
}

export function normalizeIban(iban: string): string {
  return iban.replace(/\s+/g, '').toUpperCase();
}

const get = (root: unknown, path: string[]): unknown =>
  path.reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), root);

/** Die volle IBAN, falls das Dokument sie trägt (nur Richtung App → SaaS-Instant). */
export function rawIban(doc: unknown): string | null {
  const value = normalizeValue(get(doc, ['payment', 'iban']));
  return value === null ? null : normalizeIban(value);
}

/** Dokument → flache Abbildung; die IBAN wird dabei maskiert (aus `iban` oder `ibanMasked`). */
export function flatFromDocument(doc: unknown): Flat {
  const flat: Flat = {};
  for (const field of ORGANISATION_FIELDS) {
    const path = field.path.split('.');
    if (field.kind === 'iban') {
      flat[field.path] = maskIban(rawIban(doc)) ?? normalizeValue(get(doc, ['payment', 'ibanMasked']));
    } else {
      flat[field.path] = normalizeValue(get(doc, path));
    }
  }
  return flat;
}

function setPath(root: Record<string, unknown>, path: string[], value: unknown): void {
  let node = root;
  for (const key of path.slice(0, -1)) node = (node[key] ??= {}) as Record<string, unknown>;
  node[path[path.length - 1]] = value;
}

/**
 * Flache Abbildung → Dokument für `PUT`. Eine volle IBAN kann hier gar nicht entstehen: `payment.iban` ist maskiert und
 * wird als `ibanMasked` ausgegeben, ein Feld `iban` gibt es in dieser Richtung nicht.
 */
export function documentFromFlat(
  flat: Flat,
  meta: OrganisationMeta,
  creditor: OrganisationDocument['creditor'] = null,
): OrganisationDocument {
  const doc: Record<string, unknown> = { schemaVersion: ORGANISATION_SCHEMA_VERSION };
  for (const field of ORGANISATION_FIELDS) {
    const path = field.kind === 'iban' ? ['payment', 'ibanMasked'] : field.path.split('.');
    setPath(doc, path, flat[field.path] ?? null);
  }
  doc['creditor'] = creditor;
  doc['meta'] = { changedBy: meta.changedBy, changedAt: meta.changedAt, otherApps: meta.otherApps ?? [] };
  return doc as unknown as OrganisationDocument;
}

const GROUPS = ['organisation', 'address', 'billing', 'contact', 'deputy'] as const;

/**
 * Prüft ein Dokument gegen das Schema. `fromApp`: Antwort einer Instanz (`GET`, darf die volle IBAN tragen);
 * `toApp`: Anfrage an eine Instanz (`PUT`, die volle IBAN ist verboten). Ergebnis: Liste der Befunde, leer = in Ordnung.
 */
export function validateOrganisation(doc: unknown, direction: 'fromApp' | 'toApp'): string[] {
  const problems: string[] = [];
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(doc)) return ['Das Dokument ist kein Objekt.'];
  if (doc['schemaVersion'] !== ORGANISATION_SCHEMA_VERSION) problems.push('schemaVersion: muss 1 sein.');
  const allowed = new Set(['schemaVersion', ...GROUPS, 'payment', 'creditor', 'meta']);
  for (const key of Object.keys(doc)) if (!allowed.has(key)) problems.push(`${key}: unbekannte Eigenschaft.`);

  for (const field of ORGANISATION_FIELDS) {
    if (field.kind === 'iban') continue;
    const value = get(doc, field.path.split('.'));
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') {
      problems.push(`${field.path}: muss Text oder null sein.`);
      continue;
    }
    if (value === null) continue;
    const limit = field.path === 'payment.mandate.text' ? MAX_LONG : MAX_TEXT;
    if (value.length > limit) problems.push(`${field.path}: zu lang (höchstens ${limit} Zeichen).`);
    if (field.kind === 'email' && value.trim() !== '' && (!EMAIL.test(value.trim()) || value.length > 254)) {
      problems.push(`${field.path}: keine gültige E-Mail-Adresse.`);
    }
    if (field.kind === 'method' && value !== 'direct_debit' && value !== 'bank_transfer') {
      problems.push(`${field.path}: muss direct_debit oder bank_transfer sein.`);
    }
    if (field.kind === 'datetime' && (!ISO_DATETIME.test(value) || !realDay(value) || Number.isNaN(Date.parse(value)))) {
      problems.push(`${field.path}: muss ein ISO-8601-Zeitpunkt sein.`);
    }
    if (field.kind === 'day' && (!DAY.test(value) || !realDay(value))) problems.push(`${field.path}: muss ein Tag (JJJJ-MM-TT) sein.`);
  }

  const payment = doc['payment'];
  if (isObject(payment)) {
    const iban = payment['iban'];
    if (direction === 'toApp' && iban !== undefined) problems.push('payment.iban: darf in einer Anfrage an eine Instanz nie stehen.');
    if (direction === 'fromApp' && iban !== undefined && iban !== null) {
      if (typeof iban !== 'string' || !IBAN.test(normalizeIban(iban))) problems.push('payment.iban: keine gültige IBAN.');
    }
    const masked = payment['ibanMasked'];
    if (masked !== undefined && masked !== null && (typeof masked !== 'string' || masked.length > 40)) {
      problems.push('payment.ibanMasked: muss Text oder null sein.');
    }
  } else if (payment !== undefined) problems.push('payment: muss ein Objekt sein.');

  const email = normalizeValue(get(doc, ['contact', 'email']));
  if (email === null) problems.push('contact.email: ist Pflicht.');

  const meta = doc['meta'];
  if (meta !== undefined) {
    if (!isObject(meta)) problems.push('meta: muss ein Objekt sein.');
    else {
      const at = meta['changedAt'];
      if (at !== undefined && at !== null && (typeof at !== 'string' || !ISO_DATETIME.test(at) || !realDay(at) || Number.isNaN(Date.parse(at)))) {
        problems.push('meta.changedAt: muss ein ISO-8601-Zeitpunkt sein.');
      }
      const by = meta['changedBy'];
      if (by !== undefined && by !== null && !isObject(by)) problems.push('meta.changedBy: muss ein Objekt sein.');
      const others = meta['otherApps'];
      if (others !== undefined && (!Array.isArray(others) || others.length > 50 || others.some((s) => typeof s !== 'string'))) {
        problems.push('meta.otherApps: muss eine Liste von Texten sein.');
      }
    }
  }
  return problems;
}

export interface MergeConflict {
  /** Pfad des Felds, bei der Mandatseinheit `payment.mandate`. */
  unit: string;
  winner: 'instance' | 'hub';
  /** Was verloren hat (die überschriebene Änderung), je Pfad. */
  overwritten: Flat;
}

export interface MergeResult {
  merged: Flat;
  conflicts: MergeConflict[];
  /** Einheiten, deren Wert aus der Instanz übernommen wurde. */
  adopted: string[];
}

export const unitOf = (field: OrganisationField): string => (field.unit === 'mandate' ? 'payment.mandate' : field.path);

/**
 * Dreiwegeabgleich auf Feldebene.
 *
 * `base` ist der Stand, den SaaS-Instant dieser Instanz zuletzt gesendet hat (`null` = noch nie: alles gilt dann als
 * geändert). Was in der Instanz von `base` abweicht, ist eine Änderung der Kundin; was an der Organisation davon abweicht,
 * eine Änderung hier. Nur wenn beide Seiten dasselbe Feld unterschiedlich geändert haben, entscheidet der spätere Zeitpunkt;
 * die überschriebene Seite steht in `conflicts`. Bei Gleichstand, auch 0 zu 0, gewinnt die Verwaltung.
 * Beim Startstand (`base` ist `null`) schreibt die Verwaltung ihre Werte in die Instanz und füllt leere Felder.
 */
export function mergeFlat(base: Flat | null, theirs: Flat, ours: Flat, theirsAt: number, oursAt: number): MergeResult {
  const merged: Flat = {};
  const conflicts: MergeConflict[] = [];
  const adopted: string[] = [];
  const units = new Map<string, string[]>();
  for (const field of ORGANISATION_FIELDS) units.set(unitOf(field), [...(units.get(unitOf(field)) ?? []), field.path]);

  for (const [unit, paths] of units) {
    const same = (a: Flat, b: Flat): boolean => paths.every((p) => (a[p] ?? null) === (b[p] ?? null));
    const empty: Flat = {};
    const reference = base ?? empty;
    const theirsChanged = !same(reference, theirs);
    const oursChanged = !same(reference, ours);
    let takeTheirs = false;
    if (theirsChanged && !same(theirs, ours)) {
      if (!oursChanged) takeTheirs = true;
      else {
        takeTheirs = theirsAt > oursAt;
        const lost = takeTheirs ? ours : theirs;
        conflicts.push({
          unit,
          winner: takeTheirs ? 'instance' : 'hub',
          overwritten: Object.fromEntries(paths.map((p) => [p, lost[p] ?? null])),
        });
      }
    }
    for (const p of paths) merged[p] = (takeTheirs ? theirs : ours)[p] ?? null;
    if (takeTheirs) adopted.push(unit);
  }
  return { merged, conflicts, adopted };
}

/** Die Pfade, in denen zwei flache Stände sich unterscheiden. */
export function differingPaths(a: Flat, b: Flat): string[] {
  return ORGANISATION_FIELDS.map((f) => f.path).filter((p) => (a[p] ?? null) !== (b[p] ?? null));
}
