import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decryptBuffer } from '../src/age.js';
import { sqliteBackupCmd, sqliteRestoreCmd } from '../src/jobs/sqlite.js';
import { ValidationError, parseInstanceSpec } from '../src/validate.js';
import { S3_SECRET, instance, s3Body, startHarness, type Harness } from './helpers.js';

let h: Harness;
let identity: string;

/** App mit SQLite: Dienst `web` haelt die Datei und das Daten-Verzeichnis, `worker` teilt das Volume. */
const sqliteApp = (over = {}) => {
  const { dbService: _s, dbName: _n, dbUser: _u, uploadsService: _us, uploadsPath: _up, ...rest } = instance();
  return { ...rest, sqliteService: 'web', sqlitePath: '/data/app.db', ...over };
};

beforeEach(async () => {
  h = await startHarness();
  identity = (await h.call('PUT', '/v1/target', s3Body())).json.ageIdentity;
  h.control.plan = [sqliteApp()];
  h.docker.add({ id: 'src-web', project: 'coolify-kunde1', service: 'web', running: true, sqlite: 'SQLITE-KUNDE1' });
  h.docker.add({ id: 'new-web', project: 'coolify-kunde1-neu', service: 'web', running: true, sqlite: 'LEER' });
  h.docker.add({ id: 'new-worker', project: 'coolify-kunde1-neu', service: 'worker', running: true });
});
afterEach(() => h.close());

async function job(body: unknown) {
  const r = await h.call('POST', '/v1/jobs', body);
  expect(r.status).toBe(202);
  return h.waitJob(r.json.jobId);
}

describe('Validierung der Instanzbeschreibung', () => {
  it('Postgres bleibt gueltig (Rueckwaertskompatibilitaet)', () => {
    expect(parseInstanceSpec(instance())).toMatchObject({ dbService: 'db', dbName: 'app', dbUser: 'app' });
  });
  it('Postgres: uploadsPath mit abschliessendem / bleibt gueltig', () => {
    expect(parseInstanceSpec(instance({ uploadsService: 'app', uploadsPath: '/app/uploads/' }))).toMatchObject({ uploadsPath: '/app/uploads/' });
  });
  it.each(['/', '/.', '/./', '//'])('Postgres: wurzelgleicher uploadsPath %s wird abgelehnt', (bad) => {
    expect(() => parseInstanceSpec(instance({ uploadsService: 'app', uploadsPath: bad }))).toThrow(ValidationError);
  });
  it('SQLite ohne Postgres-Felder ist gueltig', () => {
    expect(parseInstanceSpec(sqliteApp())).toEqual({ subdomain: 'kunde1', composeProject: 'coolify-kunde1', sqliteService: 'web', sqlitePath: '/data/app.db' });
  });
  it.each([
    ['keine Datenquelle', { sqliteService: undefined, sqlitePath: undefined }],
    ['beide Datenquellen', { dbService: 'db', dbName: 'a', dbUser: 'b' }],
    ['Pfad ohne Dienst', { sqliteService: undefined }],
    ['Dienst ohne Pfad', { sqlitePath: undefined }],
    ['relativer Pfad', { sqlitePath: 'data/app.db' }],
    ['.. im Pfad', { sqlitePath: '/data/../etc/x.db' }],
    ['Pfad endet auf /', { sqlitePath: '/data/' }],
    ['// im Pfad', { sqlitePath: '/data//app.db' }],
    ['/./ im Pfad', { sqlitePath: '/data/./app.db' }],
    ['// im uploadsPath', { uploadsService: 'web', uploadsPath: '/data//up' }],
    ['/./ im uploadsPath', { uploadsService: 'web', uploadsPath: '/data/./up' }],
    ['/. am Ende', { sqlitePath: '/data/.' }],
    ['Wurzel-Punkt', { sqlitePath: '/.' }],
    ['/. am Ende uploadsPath', { uploadsService: 'web', uploadsPath: '/data/.' }],
    ['Wurzel-Punkt uploadsPath', { uploadsService: 'web', uploadsPath: '/.' }],
    ['Wurzel als uploadsPath', { uploadsService: 'web', uploadsPath: '/' }],
    ['Leerzeichen im uploadsPath', { uploadsService: 'web', uploadsPath: '/data/a b' }],
    ['Sonderzeichen im Pfad', { sqlitePath: '/data/a;rm.db' }],
    ['unvollstaendiges Postgres', { sqliteService: undefined, sqlitePath: undefined, dbService: 'db' }],
  ])('lehnt ab: %s', (_n, over) => {
    expect(() => parseInstanceSpec({ ...sqliteApp(), ...over })).toThrow(ValidationError);
  });
  it('der Job-Endpunkt liefert 400 bei ungueltigem Pfad', async () => {
    expect((await h.call('POST', '/v1/jobs', { kind: 'backup', instance: sqliteApp({ sqlitePath: '/data/../x.db' }) })).status).toBe(400);
  });
});

describe('SQLite sichern, pruefen, wiederherstellen', () => {
  it('Sicherung: .sqlite.age, verschluesselt, Meldung an die Verwaltung, Pruefung ok', async () => {
    const b = await job({ kind: 'backup', instance: sqliteApp() });
    expect(b.status).toBe('succeeded');
    expect(b.result.objectKey).toMatch(/^saas\/instances\/kunde1\/2026-11-15T023000Z\.sqlite\.age$/);
    expect(h.docker.containers.find((c) => c.id === 'src-web')!.sqlitePathSeen).toBe('/data/app.db');
    const stored = h.storage.objects.get(b.result.objectKey)!.data;
    expect((await decryptBuffer(identity, stored)).toString()).toBe('SQLITE-KUNDE1');
    expect(h.control.reports).toEqual([expect.objectContaining({ kind: 'instance', objectKey: b.result.objectKey, sha256: b.result.sha256 })]);
    expect((await h.call('GET', '/v1/backups?kind=instance&subdomain=kunde1')).json).toHaveLength(1);
    expect((await job({ kind: 'verify', objectKey: b.result.objectKey })).status).toBe('succeeded');
    h.storage.objects.get(b.result.objectKey)!.data = Buffer.from('manipuliert');
    expect((await job({ kind: 'verify', objectKey: b.result.objectKey })).status).toBe('failed');
  });

  it('Sicherung mit Uploads/Daten-Verzeichnis: zusaetzlich .uploads.tar.age', async () => {
    const spec = sqliteApp({ uploadsService: 'web', uploadsPath: '/data' });
    h.control.plan = [spec];
    h.docker.containers.find((c) => c.id === 'src-web')!.uploads = 'DATEN';
    const b = await job({ kind: 'backup', instance: spec });
    expect(b.status).toBe('succeeded');
    expect([...h.storage.objects.keys()].some((k) => k.endsWith('.uploads.tar.age'))).toBe(true);
  });

  it('Fehler im Container (integrity_check): Job scheitert, nichts im Speicher, Fehlertext ohne Geheimnis', async () => {
    h.docker.containers.find((c) => c.id === 'src-web')!.failSqlite = true;
    const j = await job({ kind: 'backup', instance: sqliteApp() });
    expect(j.status).toBe('failed');
    expect(j.message).toContain('SQLite-Sicherung fehlgeschlagen');
    expect(j.message).toContain('integrity_check');
    expect(j.message).not.toContain(S3_SECRET);
    expect(h.storage.objects.size).toBe(0);
  });

  it('Sicherung nur laut Plan: abweichender Pfad wird abgelehnt', async () => {
    const j = await job({ kind: 'backup', instance: sqliteApp({ sqlitePath: '/data/anders.db' }) });
    expect(j.status).toBe('failed');
    expect(h.storage.objects.size).toBe(0);
  });

  it('Wiederherstellung: Datei ersetzt, Container ausser dem Datei-Halter stehen, danach laufen alle', async () => {
    const b = await job({ kind: 'backup', instance: sqliteApp() });
    h.docker.calls.length = 0;
    const r = await job({ kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, ageIdentity: identity, target: sqliteApp({ composeProject: 'coolify-kunde1-neu', subdomain: 'kunde1-neu' }) });
    expect(r.status).toBe('succeeded');
    const nw = h.docker.containers.find((c) => c.id === 'new-web')!;
    expect(nw.sqlite).toBe('SQLITE-KUNDE1');
    expect(nw.sqlitePathSeen).toBe('/data/app.db');
    // worker zuerst anhalten, dann Austausch per exec, dann der Datei-Halter neu starten
    expect(h.docker.calls).toEqual(['stop:new-worker', 'exec:new-web:node', 'stop:new-web', 'start:new-worker', 'start:new-web']);
    expect(h.docker.containers.every((c) => c.running)).toBe(true);
    expect(h.docker.containers.find((c) => c.id === 'src-web')!.sqlite).toBe('SQLITE-KUNDE1'); // Quelle unberuehrt
  });

  it('Wiederherstellung mit Uploads: Archiv nach dem Austausch der Datei', async () => {
    const spec = sqliteApp({ uploadsService: 'web', uploadsPath: '/data' });
    h.control.plan = [spec];
    h.docker.containers.find((c) => c.id === 'src-web')!.uploads = 'DATEN';
    const b = await job({ kind: 'backup', instance: spec });
    h.docker.calls.length = 0;
    const r = await job({
      kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, uploadsSha256: h.control.reports[0]!.uploadsSha256,
      ageIdentity: identity, target: { ...spec, composeProject: 'coolify-kunde1-neu', subdomain: 'kunde1-neu' },
    });
    expect(r.status).toBe('succeeded');
    expect(h.docker.calls).toEqual(['stop:new-worker', 'exec:new-web:node', 'exec:new-web:tar', 'stop:new-web', 'start:new-worker', 'start:new-web']);
    expect(h.docker.containers.find((c) => c.id === 'new-web')!.uploads).toBe('DATEN');
  });

  it('Datei im Uploads-Pfad: tar schliesst sie und -wal/-shm/-journal aus; scheitert der Austausch, wird nichts entpackt', async () => {
    const spec = sqliteApp({ uploadsService: 'web', uploadsPath: '/data' });
    h.control.plan = [spec];
    h.docker.containers.find((c) => c.id === 'src-web')!.uploads = 'DATEN';
    const b = await job({ kind: 'backup', instance: spec });
    const target = { ...spec, composeProject: 'coolify-kunde1-neu', subdomain: 'kunde1-neu' };
    const req = { kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, uploadsSha256: h.control.reports[0]!.uploadsSha256, ageIdentity: identity, target };
    const nw = h.docker.containers.find((c) => c.id === 'new-web')!;
    nw.failSqlite = true;
    h.docker.calls.length = 0;
    expect((await job(req)).status).toBe('failed');
    expect(nw.sqlite).toBe('LEER');
    expect(nw.tarArgs).toBeUndefined();
    expect(h.docker.calls).not.toContain('exec:new-web:tar');
    nw.failSqlite = false;
    expect((await job(req)).status).toBe('succeeded');
    expect(nw.tarArgs).toEqual(['tar', 'xzf', '-', ...['', '-wal', '-shm', '-journal'].map((x) => `--exclude=./app.db${x}`), '-C', '/data']);
    expect(nw.sqlite).toBe('SQLITE-KUNDE1');
  });

  it('tar scheitert nach dem Austausch: Job failed, DB-Container neu gestartet, alle laufen wieder', async () => {
    const spec = sqliteApp({ uploadsService: 'web', uploadsPath: '/data' });
    h.control.plan = [spec];
    h.docker.containers.find((c) => c.id === 'src-web')!.uploads = 'DATEN';
    const b = await job({ kind: 'backup', instance: spec });
    h.docker.failTar = true;
    h.docker.calls.length = 0;
    const r = await job({
      kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, uploadsSha256: h.control.reports[0]!.uploadsSha256,
      ageIdentity: identity, target: { ...spec, composeProject: 'coolify-kunde1-neu', subdomain: 'kunde1-neu' },
    });
    expect(r.status).toBe('failed');
    expect(h.docker.containers.find((c) => c.id === 'new-web')!.sqlite).toBe('SQLITE-KUNDE1'); // Austausch ist erfolgt
    expect(h.docker.calls).toEqual(['stop:new-worker', 'exec:new-web:node', 'exec:new-web:tar', 'stop:new-web', 'start:new-web', 'start:new-worker']);
    expect(h.docker.containers.every((c) => c.running)).toBe(true);
  });

  it('Fehler beim Austausch: alte Datei bleibt, angehaltene Container laufen wieder', async () => {
    const b = await job({ kind: 'backup', instance: sqliteApp() });
    const nw = h.docker.containers.find((c) => c.id === 'new-web')!;
    nw.failSqlite = true;
    const r = await job({ kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, ageIdentity: identity, target: sqliteApp({ composeProject: 'coolify-kunde1-neu' }) });
    expect(r.status).toBe('failed');
    expect(r.message).toContain('SQLite-Wiederherstellung fehlgeschlagen');
    expect(nw.sqlite).toBe('LEER');
    expect(h.docker.containers.every((c) => c.running)).toBe(true);
  });

  it('lehnt eine laufende Instanz (im Plan) als Ziel ab, ohne etwas anzuhalten', async () => {
    const b = await job({ kind: 'backup', instance: sqliteApp() });
    h.docker.calls.length = 0;
    const r = await job({ kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, ageIdentity: identity, target: sqliteApp() });
    expect(r.status).toBe('failed');
    expect(h.docker.calls).toEqual([]);
  });

  it('Datei-Halter laeuft nicht: Wiederherstellung abgelehnt, nichts angehalten', async () => {
    const b = await job({ kind: 'backup', instance: sqliteApp() });
    h.docker.containers.find((c) => c.id === 'new-web')!.running = false;
    h.docker.calls.length = 0;
    const r = await job({ kind: 'restore', objectKey: b.result.objectKey, sha256: b.result.sha256, ageIdentity: identity, target: sqliteApp({ composeProject: 'coolify-kunde1-neu' }) });
    expect(r.status).toBe('failed');
    expect(h.docker.calls).toEqual([]);
  });
});

// Die echten Skripte gegen eine echte SQLite-Datei im WAL-Betrieb (ohne Docker). Braucht node:sqlite (Node >= 22.13).
const sqliteModule = await import('node:sqlite').catch(() => null);
describe.skipIf(!sqliteModule)('Skripte im Container (echtes node:sqlite)', () => {
  const run = (cmd: string[], input?: Buffer) => spawnSync(cmd[0] === 'node' ? process.execPath : cmd[0]!, cmd.slice(1), { input, maxBuffer: 1 << 26 });
  let dir: string;
  let db: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sqlite-skript-'));
    db = path.join(dir, 'app.db');
    const d = new sqliteModule!.DatabaseSync(db);
    d.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('eins'),('zwei');");
    d.close();
  });

  it('Sicherung liefert eine lesbare Kopie, Wiederherstellung ersetzt die Datei und entfernt -wal/-shm', () => {
    const live = new sqliteModule!.DatabaseSync(db); // offene Verbindung wie die laufende App
    live.exec("INSERT INTO t VALUES ('im-wal')");
    const b = run(sqliteBackupCmd(db));
    expect(b.status).toBe(0);
    const copy = path.join(dir, 'copy.db');
    writeFileSync(copy, b.stdout);
    const c = new sqliteModule!.DatabaseSync(copy);
    expect(c.prepare('SELECT v FROM t ORDER BY rowid').all().map((r) => r['v'])).toEqual(['eins', 'zwei', 'im-wal']);
    c.close();
    live.close();

    writeFileSync(db + '-wal', 'veraltet');
    writeFileSync(db + '-shm', 'veraltet');
    const r = run(sqliteRestoreCmd(db), b.stdout);
    expect(r.status).toBe(0);
    expect(readFileSync(db).equals(b.stdout)).toBe(true);
    expect(() => readFileSync(db + '-wal')).toThrow();
    expect(() => readFileSync(db + '-shm')).toThrow();
  });

  it('Wiederherstellung einer kaputten Datei scheitert und laesst die alte Datei unberuehrt', () => {
    const before = readFileSync(db);
    const r = run(sqliteRestoreCmd(db), Buffer.from('das ist keine sqlite-datei'.repeat(100)));
    expect(r.status).toBe(1);
    expect(readFileSync(db).equals(before)).toBe(true);
  });

  it.each([0, 1])('Wiederherstellung mit %i Byte Eingabe scheitert, alte Datei und Verzeichnis bleiben unberuehrt', (n) => {
    const before = readFileSync(db);
    const files = readdirSync(dir).sort();
    expect(run(sqliteRestoreCmd(db), Buffer.alloc(n)).status).toBe(1);
    expect(readFileSync(db).equals(before)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(files);
  });

  it('Wiederherstellung einer abgeschnittenen Kopie scheitert', () => {
    const before = readFileSync(db);
    const b = run(sqliteBackupCmd(db));
    expect(run(sqliteRestoreCmd(db), b.stdout.subarray(0, b.stdout.length - 4096)).status).toBe(1);
    expect(readFileSync(db).equals(before)).toBe(true);
  });

  it('Wiederherstellung behaelt den Modus der alten Datei und raeumt alte .restore-Reste derselben DB weg', () => {
    chmodSync(db, 0o664);
    writeFileSync(db + '.restore-99999', 'rest');
    writeFileSync(path.join(dir, 'andere.db.restore-1'), 'fremd');
    const b = run(sqliteBackupCmd(db));
    expect(run(sqliteRestoreCmd(db), b.stdout).status).toBe(0);
    expect(statSync(db).mode & 0o777).toBe(0o664);
    expect(readdirSync(dir).sort()).toEqual(['andere.db.restore-1', 'app.db']);
  });

  it('Symlink als Pfad: Zieldatei wird ersetzt, der Link bleibt ein Link', () => {
    const vol = path.join(dir, 'vol');
    mkdirSync(vol);
    const real = path.join(vol, 'real.db');
    const link = path.join(dir, 'link.db');
    writeFileSync(real, readFileSync(db));
    symlinkSync(real, link);
    const b = run(sqliteBackupCmd(db));
    expect(run(sqliteRestoreCmd(link), b.stdout).status).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real).equals(b.stdout)).toBe(true);
  });

  it('haengender Symlink und Symlink-Schleife: Abbruch, nichts angelegt', () => {
    const dangling = path.join(dir, 'dangling.db');
    const a = path.join(dir, 'a.db');
    const b2 = path.join(dir, 'b.db');
    symlinkSync(path.join(dir, 'fehlt.db'), dangling);
    symlinkSync(b2, a);
    symlinkSync(a, b2);
    const b = run(sqliteBackupCmd(db));
    const files = readdirSync(dir).sort();
    for (const l of [dangling, a]) {
      const r = run(sqliteRestoreCmd(l), b.stdout);
      expect(r.status).toBe(1);
      expect(r.stderr.toString()).toContain('Symlink ohne aufloesbares Ziel');
      expect(lstatSync(l).isSymbolicLink()).toBe(true);
    }
    expect(readdirSync(dir).sort()).toEqual(files);
  });

  it('Verzeichnis app.db.restore-5 blockiert die Wiederherstellung nicht', () => {
    mkdirSync(db + '.restore-5');
    const b = run(sqliteBackupCmd(db));
    expect(run(sqliteRestoreCmd(db), b.stdout).status).toBe(0);
    expect(readFileSync(db).equals(b.stdout)).toBe(true);
    expect(lstatSync(db + '.restore-5').isDirectory()).toBe(true);
  });

  it('Sicherung hinterlaesst keine Arbeitskopie in tmpdir, auch nicht bei abgebrochenem stdout (EPIPE)', async () => {
    const d = new sqliteModule!.DatabaseSync(db);
    d.exec("CREATE TABLE big(v TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000) INSERT INTO big SELECT hex(randomblob(100)) FROM n;");
    d.close();
    const tmp = mkdtempSync(path.join(tmpdir(), 'sqlite-tmp-'));
    expect(spawnSync(process.execPath, sqliteBackupCmd(db).slice(1), { env: { ...process.env, TMPDIR: tmp }, maxBuffer: 1 << 26 }).status).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
    const child = spawn(process.execPath, sqliteBackupCmd(db).slice(1), { env: { ...process.env, TMPDIR: tmp } });
    child.stdout.once('data', () => child.stdout.destroy());
    await new Promise((ok) => child.on('close', ok));
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('Sicherung einer fehlenden Datei im vorhandenen Verzeichnis scheitert und legt nichts an', () => {
    const missing = path.join(dir, 'fehlt.db');
    expect(run(sqliteBackupCmd(missing)).status).toBe(1);
    expect(existsSync(missing)).toBe(false);
  });

  it('Sicherung einer fehlenden Datenbank scheitert mit Exit 1', () => {
    expect(run(sqliteBackupCmd(path.join(dir, 'gibt-es-nicht', 'x.db'))).status).toBe(1);
  });
});
