import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { promises as dnsPromises, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { METRICS_RESPONSE_MAX_BYTES, readLimited } from '../instances/metrics-fetch.service';
import { isForbiddenAddress, loopbackAllowed } from './ssrf-guard';

/** Injektionsmarke des HTTP-Zugriffs auf die Organisations-Schnittstelle einer Instanz (auswechselbar für Tests). */
export const ORGANISATION_HTTP = 'ORGANISATION_HTTP';

export const ORGANISATION_TIMEOUT_MS = 15_000;

export interface OrganisationRequest {
  method: 'GET' | 'PUT';
  url: string;
  token: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Ziel nennt ein Mensch (Probe-Instanz): jede aufgelöste Adresse wird beim Verbinden geprüft (siehe `ssrf-guard`). */
  guarded?: boolean;
}

/** Feste Fehlerarten; nie ein durchgereichter Wortlaut. */
export type OrganisationHttpError = 'timeout' | 'unreachable' | 'rejected' | 'unexpected_response';

export type OrganisationResponse =
  | { ok: true; status: number; body: unknown; headers: Record<string, string> }
  | { ok: false; error: OrganisationHttpError; status?: number };

export type OrganisationHttp = (request: OrganisationRequest) => Promise<OrganisationResponse>;

/** Der echte Abruf: Token nur an die Instanz selbst (keine Weiterleitung), begrenzte Antwort, endliche Zeit. */
export const organisationViaHttp: OrganisationHttp = async (request) => {
  if (request.guarded === true) return guardedRequest(request);
  const abort = new AbortController();
  const clock = setTimeout(() => abort.abort(), ORGANISATION_TIMEOUT_MS);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      signal: abort.signal,
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${request.token}`,
        Accept: 'application/json',
        ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...request.headers,
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    });
    const headers = Object.fromEntries(response.headers.entries());
    if (response.status === 401 || response.status === 403) {
      // Der Körper einer Ablehnung wird nicht gelesen, nicht ausgewertet und nicht weitergegeben.
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, error: 'rejected', status: response.status };
    }
    const text = await readLimited(response, METRICS_RESPONSE_MAX_BYTES);
    if (text === null) return { ok: false, error: 'unexpected_response', status: response.status };
    let body: unknown = null;
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) return { ok: false, error: 'unexpected_response', status: response.status };
      }
    }
    return { ok: true, status: response.status, body, headers };
  } catch (exception) {
    const aborted = exception instanceof Error && (exception.name === 'AbortError' || exception.name === 'TimeoutError');
    return { ok: false, error: aborted ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(clock);
  }
};

/** Löst einen Namen in alle Adressen auf (auswechselbar für den Test des Verbindungszeit-Schutzes). */
export type HostResolver = (host: string) => Promise<LookupAddress[]>;
const resolveAllHost: HostResolver = (host) => dnsPromises.lookup(host, { all: true });

/**
 * `lookup`-Hook von Node: Bei `options.all` (Node 20+ mit autoSelectFamily) muss ein ARRAY zurückkommen, sonst die
 * Einzeladresse. Jede aufgelöste Adresse wird geprüft; eine unzulässige verwirft die Verbindung.
 */
export function guardedLookup(
  host: string,
  options: { all?: boolean; family?: number | string },
  callback: (error: Error | null, address: string | LookupAddress[], family?: number) => void,
  loopback: boolean,
  resolveHost: HostResolver,
): void {
  resolveHost(host).then(
    (found) => {
      const wanted = options.family === 4 || options.family === 6 ? found.filter((a) => a.family === options.family) : found;
      if (wanted.length === 0 || (!loopback && wanted.some((a) => isForbiddenAddress(a.address)))) {
        return callback(new Error('Zieladresse nicht zulässig'), '', 4);
      }
      return options.all === true ? callback(null, wanted) : callback(null, wanted[0]!.address, wanted[0]!.family);
    },
    (error: Error) => callback(error, '', 4),
  );
}

/**
 * Verbindung mit Prüfung zur Verbindungszeit: Der Name wird hier aufgelöst und JEDE Adresse geprüft, bevor verbunden wird; so
 * hilft auch ein Namenswechsel zwischen Prüfung und Aufruf (DNS-Rebinding) nicht. Ohne Weiterleitung, Antwort begrenzt.
 */
export function guardedRequest(
  request: OrganisationRequest,
  resolveHost: HostResolver = resolveAllHost,
  /** Gesamtfrist für Verbinden, Senden und Lesen (der Leerlauf-Timeout allein ließe eine tröpfelnde Antwort ewig laufen). */
  totalMs = ORGANISATION_TIMEOUT_MS,
): Promise<OrganisationResponse> {
  return new Promise((resolve) => {
    const url = new URL(request.url);
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);
    const loopback = loopbackAllowed() && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    let deadline: NodeJS.Timeout | undefined;
    const done = (value: OrganisationResponse) => {
      clearTimeout(deadline);
      resolve(value);
    };
    // Eine Adresse als Zahl umgeht `lookup`: sie wird hier geprüft.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (!loopback && isIP(literal) !== 0 && isForbiddenAddress(literal)) return done({ ok: false, error: 'unreachable' });
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = send(
      url,
      {
        method: request.method,
        timeout: ORGANISATION_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${request.token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
          ...request.headers,
        },
        lookup: (host, options, callback) => guardedLookup(host, options, callback as never, loopback, resolveHost),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status === 401 || status === 403) {
          response.destroy();
          return done({ ok: false, error: 'rejected', status });
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) if (typeof value === 'string') headers[key] = value;
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > METRICS_RESPONSE_MAX_BYTES) {
            response.destroy();
            return done({ ok: false, error: 'unexpected_response', status });
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status >= 300 && status < 400) return done({ ok: false, error: 'unexpected_response', status });
          let parsed: unknown = null;
          if (text.trim() !== '') {
            try {
              parsed = JSON.parse(text);
            } catch {
              if (status < 300) return done({ ok: false, error: 'unexpected_response', status });
            }
          }
          return done({ ok: true, status, body: parsed, headers });
        });
        response.on('error', () => done({ ok: false, error: 'unreachable' }));
      },
    );
    deadline = setTimeout(() => {
      outgoing.destroy();
      done({ ok: false, error: 'timeout' });
    }, totalMs);
    outgoing.on('timeout', () => {
      outgoing.destroy();
      done({ ok: false, error: 'timeout' });
    });
    outgoing.on('error', () => done({ ok: false, error: 'unreachable' }));
    outgoing.end(body);
  });
}
