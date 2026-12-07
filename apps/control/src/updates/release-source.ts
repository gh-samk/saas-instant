import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Zeitgrenze von `git ls-remote` (Millisekunden). */
export const LS_REMOTE_TIMEOUT_MS = 20_000;

/** Liefert die rohe Ausgabe von `git ls-remote --tags` für ein Repository. Auswechselbar für Prüfläufe. */
export type LsRemote = (repository: string) => Promise<string>;

/** Injektionsmarke von `LsRemote`. */
export const LS_REMOTE = 'LS_REMOTE';

/** Nur ein öffentliches HTTPS-Repository ohne eingebettete Zugangsdaten gilt als Release-Quelle. */
export function isHttpsRepository(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/** Kein Shell-String: `execFile` mit Argumentliste, Zeitlimit und ohne Rückfrage nach Zugangsdaten. */
export const realLsRemote: LsRemote = async (repository) => {
  if (!isHttpsRepository(repository)) throw new Error('Die Release-Quelle muss eine https-Adresse ohne Zugangsdaten sein.');
  const { stdout } = await run('git', ['ls-remote', '--tags', '--refs', '--', repository], {
    timeout: LS_REMOTE_TIMEOUT_MS,
    maxBuffer: 5 * 1024 * 1024,
    env: { PATH: process.env['PATH'], GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https' },
  });
  return stdout;
};

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

function parts(tag: string): [number, number, number] {
  const m = SEMVER.exec(tag);
  return m === null ? [0, 0, 0] : [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Positiv, wenn `a` neuer ist als `b`. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** Längere Tag-Namen kommen nie in den Muster-Abgleich (Schutz vor teurem Regex auf fremder Eingabe). */
const MAX_TAG_LENGTH = 40;

/**
 * Release-Tags aus der Ausgabe von `git ls-remote --tags --refs`, neueste zuerst. Ein Tag zählt, wenn er das
 * Muster des Manifests erfüllt UND die Form `vX.Y.Z` hat (Vorabversionen wie `v1.2.0-rc1` nie).
 */
export function releaseTags(output: string, pattern: string): string[] {
  const filter = new RegExp(pattern);
  const names = output
    .split('\n')
    .map((row) => /\trefs\/tags\/(\S+)$/.exec(row)?.[1])
    .filter((name): name is string => name !== undefined && name.length <= MAX_TAG_LENGTH && SEMVER.test(name) && filter.test(name));
  return [...new Set(names)].sort((a, b) => compareVersions(b, a));
}

/** Gibt es etwas Neueres als das, was läuft? `deployed = null` (folgt dem Standard-Branch) gilt als veraltet. */
export function updateAvailable(deployed: string | null, latest: string | null): boolean {
  return latest !== null && (deployed === null || compareVersions(latest, deployed) > 0);
}
