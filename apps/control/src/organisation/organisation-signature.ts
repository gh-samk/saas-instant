import { createHmac, randomUUID, timingSafeEqual } from 'crypto';

/** Kopfzeile der signierten Meldung (und der signierten Antwort bei der Vertragsprüfung). */
export const SIGNATURE_HEADER = 'x-organisation-signature';

/** So weit darf der Zeitstempel einer Meldung von der Uhr der Verwaltung abweichen. */
export const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

/** Kennung, die bei der Vertragsprüfung an die Stelle der Instanz-Kennung tritt. */
export const CONTRACT_CHECK_SUBJECT = 'contract-check';

const mac = (key: string, subject: string, timestamp: number, nonce: string): string =>
  createHmac('sha256', key).update(`${timestamp}.${nonce}.${subject}`, 'utf8').digest('hex');

/**
 * `t=<Unix-Sekunden>,n=<Nonce>,v1=<HMAC-SHA256 hex>` über `<t>.<n>.<subject>`. Der Hinweis trägt keine Daten; `subject` ist
 * die Instanz-Kennung aus der Adresse, damit eine abgefangene Meldung bei keiner anderen Instanz gilt.
 */
export function signatureHeader(key: string, subject: string, now = Date.now(), nonce: string = randomUUID()): string {
  const timestamp = Math.floor(now / 1000);
  return `t=${timestamp},n=${nonce},v1=${mac(key, subject, timestamp, nonce)}`;
}

export interface ParsedSignature {
  timestamp: number;
  nonce: string;
  signature: string;
}

export function parseSignature(value: string | undefined): ParsedSignature | null {
  if (value === undefined || value.length > 300) return null;
  const parts = Object.fromEntries(value.split(',').map((part) => part.trim().split(/=(.*)/s).slice(0, 2)));
  const timestamp = Number(parts['t']);
  const nonce = parts['n'];
  const signature = parts['v1'];
  if (!Number.isInteger(timestamp) || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return null;
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return null;
  return { timestamp, nonce, signature };
}

/** `ok`, wenn Signatur und Zeitfenster stimmen. Die Nonce prüft der Aufrufer gegen seinen Speicher (Replay). */
export function verifySignature(
  key: string,
  subject: string,
  value: string | undefined,
  now = Date.now(),
): { kind: 'ok'; nonce: string } | { kind: 'invalid' | 'expired' } {
  const parsed = parseSignature(value);
  if (parsed === null) return { kind: 'invalid' };
  const expected = Buffer.from(mac(key, subject, parsed.timestamp, parsed.nonce), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(parsed.signature, 'hex'))) return { kind: 'invalid' };
  if (Math.abs(now - parsed.timestamp * 1000) > SIGNATURE_TOLERANCE_MS) return { kind: 'expired' };
  return { kind: 'ok', nonce: parsed.nonce };
}
