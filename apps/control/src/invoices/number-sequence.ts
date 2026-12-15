import type { Prisma } from '.prisma/control-client';
import { InvoicePrefixMissingError } from './invoice.errors';

/**
 * DER LÜCKENLOSE NUMMERNKREIS JE APP.
 *
 * Harte Regel R2, wörtlich: „Die fortlaufende Rechnungsnummer wird erst beim
 * Festschreiben vergeben, in derselben Datenbanktransaktion, mit Sperre gegen
 * Nebenläufigkeit. Es darf keine Lücke im Nummernkreis entstehen."
 *
 * Format `<KÜRZEL>-<JJJJ>-<NNNN>`, z. B. `TER-2026-0001`. Jede App hat ihren
 * eigenen Kreis, in jedem Jahr beginnt er neu bei 1.
 *
 * WARUM KEINE POSTGRES-SEQUENZ: `nextval` ist absichtlich transaktions-
 * UNabhängig. Wer eine Nummer zieht und zurückrollt, hinterlässt eine LÜCKE.
 *
 * STATTDESSEN EINE ZÄHLERTABELLE JE APP UND JAHR (`InvoiceCounter`).
 * `INSERT … ON CONFLICT DO UPDATE` sperrt die Zeile bis zum Ende der
 * Transaktion: Keine Doppelnummer, weil die zweite Festschreibung wartet.
 * Keine Lücke, weil ein Rollback den Zähler mit zurücknimmt. Voraussetzung ist
 * READ COMMITTED (der Aufrufer setzt es ausdrücklich).
 *
 * DAS KÜRZEL wird mit `FOR SHARE` auf der App-Zeile gelesen: Während Rechnungen
 * festgeschrieben werden, kann es niemand ändern (`AppSettingsService`).
 */

/** Format der Rechnungsnummer: `KÜRZEL-JJJJ-NNNN`, mindestens vier Stellen. */
export function formatNumber(prefix: string, year: number, running: number): string {
  return `${prefix}-${year}-${String(running).padStart(4, '0')}`;
}

/**
 * Zerlegt eine Rechnungsnummer. `null`, wenn sie nicht dem Format entspricht.
 * Ab der 10.000. Rechnung eines Kreises wird die Nummer fünfstellig; verglichen
 * wird deshalb numerisch.
 */
export function splitNumber(
  number: string,
): { prefix: string; year: number; running: number } | null {
  const hits = /^([A-Z0-9]{2,6})-(\d{4})-(\d{4,})$/.exec(number);
  if (hits === null) return null;
  return { prefix: hits[1] as string, year: Number(hits[2]), running: Number(hits[3]) };
}

/**
 * Vergibt die nächste Nummer des Kreises (App, Jahr) — INNERHALB einer
 * laufenden Transaktion (der Typ macht einen Aufruf außerhalb unmöglich).
 */
export async function assignNextNumber(
  tx: Prisma.TransactionClient,
  appId: string,
  year: number,
): Promise<string> {
  if (!Number.isInteger(year) || year < 1970 || year > 9999) {
    throw new TypeError(`Unbrauchbares Rechnungsjahr: ${year}`);
  }
  const apps = await tx.$queryRaw<{ invoicePrefix: string | null; name: string }[]>`
    SELECT "invoicePrefix", "name" FROM "App" WHERE "id" = ${appId} FOR SHARE`;
  const prefix = apps[0]?.invoicePrefix ?? null;
  if (prefix === null) throw new InvoicePrefixMissingError(apps[0]?.name ?? appId);

  // Zeile des Kreises anlegen, falls es sie noch nicht gibt (eine gleichzeitige Anlage wartet auf die erste), und sie
  // dann hochzählen: Das UPDATE hält die Zeilensperre bis zum Ende der Transaktion, ein Rollback gibt die Nummer zurück.
  await tx.$executeRaw`
    INSERT INTO "InvoiceCounter" ("appId", "year", "last") VALUES (${appId}, ${year}, 0)
    ON CONFLICT ("appId", "year") DO NOTHING`;
  const counter = await tx.$queryRaw<{ last: number }[]>`
    UPDATE "InvoiceCounter" SET "last" = "last" + 1
    WHERE "appId" = ${appId} AND "year" = ${year}
    RETURNING "last"`;
  return formatNumber(prefix, year, counter[0]!.last);
}
