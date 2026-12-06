import { createHash, timingSafeEqual } from 'crypto';
import { hashToken } from '../common/one-time-token';

/**
 * Vergleicht den mitgeschickten Schlüssel zeitkonstant mit dem erwarteten.
 *
 * Verglichen werden die SHA-256-SUMMEN, nicht die Zeichenketten selbst. Der
 * Grund ist die Länge: `timingSafeEqual` verlangt gleich lange Puffer, ein
 * vorgeschalteter Längenvergleich verrät also die Länge des Geheimnisses.
 * Über die Summe sind beide Seiten immer 32 Byte lang, und die Laufzeit hängt
 * an nichts, was der Aufrufer beeinflusst.
 *
 * Ein leerer oder fehlender Schlüssel ist immer falsch — und wird trotzdem
 * denselben Weg entlang geprüft.
 */
export function keyMatches(
  included: string | undefined,
  expected: string,
): boolean {
  if (expected === '') return false;
  const a = createHash('sha256').update(included ?? '', 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** Name des Headers, in dem der Schlüssel steht. */
export const KEY_HEADER = 'x-inquiry-key';

/**
 * Die Hashes der Anfrage-Schlüssel ALLER Apps, im Speicher.
 *
 * Gebraucht, weil der Zähler-Schlüssel des Rate-Limits (`inquiry-tracker.ts`) synchron
 * und nur mit dem Request entscheidet, ob er dem Absender-Header des Webseiten-Proxys
 * glauben darf – eine Datenbankabfrage ist dort nicht möglich. Der Bestand wird beim Start und
 * bei jeder Rotation neu gesetzt (`AppKeyService`).
 *
 * Die Verwaltung läuft als EIN Prozess (ein Dienst `control-api` in docker-compose, keine Replikate; siehe
 * `docs/architecture.md`). shortcut: gilt je Prozess; bei mehreren Verwaltungsprozessen wirkt eine Rotation in den anderen
 * erst nach Neustart auf den Zähler (die Prüfung des Schlüssels selbst liest immer die Datenbank).
 */
const appKeyHashes = new Set<string>();

export function setAppKeyHashes(hashes: Iterable<string>): void {
  appKeyHashes.clear();
  for (const hash of hashes) appKeyHashes.add(hash);
}

/** Ist das ein gültiger Anfrage-Schlüssel irgendeiner App? */
export function appKeyKnown(included: string | undefined): boolean {
  return included !== undefined && included !== '' && appKeyHashes.has(hashToken(included));
}
