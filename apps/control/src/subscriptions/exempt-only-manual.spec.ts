import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * „Befreit" (`exempt`) setzt NUR das angemeldete Personal von Hand — als
 * ABWESENHEIT NACHGEPRÜFT, nicht versprochen. Der Quellbaum darf den Wert nur
 * an den benannten Stellen kennen, und `trigger: 'manual'` steht nur im
 * manuellen Abo-Endpunkt (`SubscriptionService`). Zeitplan, öffentliche
 * Anfrage, Aufnahmeformular und Seed haben keinen Weg dorthin.
 */
const SRC = join(__dirname, '..');
const FRONTEND = ['components', 'context', 'lib', 'pages', 'utils', 'i18n'];

function backendFiles(folder = SRC, prefix = ''): { path: string; content: string }[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return FRONTEND.includes(entry.name) ? [] : backendFiles(join(folder, entry.name), `${prefix}${entry.name}/`);
    }
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)
      ? [{ path: `${prefix}${entry.name}`, content: readFileSync(join(folder, entry.name), 'utf8') }]
      : [];
  });
}

const files = [
  ...backendFiles(),
  { path: 'prisma/demo-seed.ts', content: readFileSync(join(SRC, '..', 'prisma', 'demo-seed.ts'), 'utf8') },
];
const holding = (needle: RegExp) => files.filter((f) => needle.test(f.content)).map((f) => f.path).sort();
/** Aufrufer des Phasenwechsels (ohne ihn selbst). */
const callers = files.filter((f) => /performStatusChange\(/.test(f.content) && f.path !== 'companies/status-change.ts');

/**
 * Je Datei die erlaubten Schreib-Operationen auf `subscription`; `rawSelect`: Roh-SQL auf
 * `Subscription` nur als `SELECT` (Zeilensperre). Nur ein Teil schreibt `phase` (siehe Test);
 * `company.service.ts` löscht Abos mit der Organisation und kann keine Phase setzen.
 * Alle übrigen Prüfungen laufen für JEDE Datei, auch für die hier genannten.
 */
const WRITERS: Record<string, { ops: string[]; rawSelect?: boolean }> = {
  'companies/status-change.ts': { ops: ['updateMany'] },
  'companies/company.service.ts': { ops: ['deleteMany'] },
  'subscriptions/subscription.service.ts': { ops: ['create', 'update', 'updateMany'], rawSelect: true },
  // `updateMany`: nur die Neuausstellung des Bestätigungslinks einer unbestätigten Anfrage (Token-Felder,
  // nie `phase`) — die Liste der Phasenschreiber unten bleibt unverändert und beweist es.
  'public/public.service.ts': { ops: ['create', 'updateMany'] },
  'intake/intake.service.ts': { ops: ['updateMany'] },
  'prisma/demo-seed.ts': { ops: ['create'] },
  // Einmal-Import der alten Verwaltung: schreibt `phase` (in `subscriptionData`, nicht im Aufruf), die Abbildung kennt kein `exempt`.
  'cli/import-soziolog.ts': { ops: ['create'] },
  // Nur die Zeilensperre vor der Prüfung „läuft noch ein Abo?" (gleiche Reihenfolge wie der Phasenwechsel).
  'instances/purge.service.ts': { ops: [], rawSelect: true },
};
const READS = '(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|aggregate|groupBy)';
const WRITE_CALL = /\.subscription\.(update|updateMany|create|createMany|upsert)\(/g;
const RAW_CALL = /\$(?:execute|query)Raw(?:Unsafe)?\s*(?:<[^>]*>)?\s*(`|\()/g;

/** Argumente eines Aufrufs bis zur schließenden Klammer. */
function argumentsFrom(content: string, start: number): string {
  let depth = 1;
  let i = start;
  for (; i < content.length && depth > 0; i += 1) {
    if (content[i] === '(') depth += 1;
    if (content[i] === ')') depth -= 1;
  }
  return content.slice(start, i);
}

/**
 * GROBE TEXTREGEL, kein Parser: Außerhalb der Allowlist darf nichts auf das Prisma-Modell
 * `subscription` zugreifen, was schreiben könnte (nur `find*`, `count`, `aggregate`, `groupBy`),
 * und in Roh-SQL darf `Subscription` gar nicht vorkommen. Sie fängt auch Alias, Klammerzugriff
 * und beliebige Anführungszeichen ab, ist aber bewusst streng: ein Alias auf eine Relation
 * (`const s = row.subscription;`) fällt ebenfalls auf. Wer sie umgeht, etwa über ein
 * dynamisches `tx[name]`, muss dafür absichtlich Code bauen, den ein Review sieht.
 */
function scanWrites(sources: { path: string; content: string }[]): { outside: string[]; withPhase: string[] } {
  const outside: string[] = [];
  const withPhase: string[] = [];
  for (const f of sources) {
    const c = f.content;
    const { ops = [], rawSelect = false } = WRITERS[f.path] ?? {};
    const bad = (why: string) => outside.push(`${f.path}:${why}`);
    for (const m of c.matchAll(WRITE_CALL)) {
      const args = argumentsFrom(c, m.index! + m[0].length);
      if (/\bphase\b/.test(args.slice(Math.max(args.search(/\bdata\b/), 0)))) withPhase.push(`${f.path}:${m[1]}`);
    }
    // (a) Zugriff auf das Modell: nur lesend oder mit einer für die Datei erlaubten Operation.
    const okFollows = (end: number) =>
      new RegExp(`^\\s*\\.\\s*(?:${READS}${ops.map((o) => `|${o}`).join('')})\\s*\\(`).test(c.slice(end));
    const access = /(?:\b(?:tx|prisma|db|client|trx|transaction)\b|this\.prisma|\bprisma\w*)\s*\.\s*subscription\b|\[\s*['"`]subscription['"`]\s*\]/g;
    for (const m of c.matchAll(access)) if (!okFollows(m.index! + m[0].length)) bad('model-access');
    for (const m of c.matchAll(/\.\s*subscription\s*\.\s*(update|updateMany|create|createMany|upsert|delete|deleteMany)\b/g)) {
      if (!ops.includes(m[1]!)) bad(`write-call ${m[1]}`);
    }
    if (/=\s*[\w$.]*\.subscription\s*[;,)]/.test(c)) bad('alias');
    if (/\{[^}]*\bsubscription\b[^}]*\}\s*=\s*(?:this\.)?(?:tx|prisma|db|client)\b/.test(c)) bad('destructured');
    if (/subscriptions:\s*\{\s*(?:create|createMany|update|updateMany|upsert|connectOrCreate|delete|deleteMany|set)\b/.test(c)) bad('nested-write');
    // (b) Roh-SQL ohne `Subscription`, egal mit welchen Anführungszeichen (Einsetzungen `${…}` zählen nicht).
    for (const m of c.matchAll(RAW_CALL)) {
      const start = m.index! + m[0].length;
      const body = (m[1] === '`' ? c.slice(start, c.indexOf('`', start)) : argumentsFrom(c, start)).replace(/\$\{[^}]*\}/g, '');
      if (/subscription/i.test(body) && !(rawSelect && /^\s*SELECT\b/i.test(body))) bad('raw-sql');
    }
  }
  return { outside, withPhase };
}

describe('exempt wird nur von Hand gesetzt', () => {
  it('kennt den Wert nur in Phasenliste und Wechselschranke', () => {
    expect(holding(/["']exempt["']/)).toEqual(['companies/status-change.ts', 'subscriptions/subscription.status.ts']);
  });

  it('löst Wechsel nur manuell über den Abo-Endpunkt aus; der Zeitplan nur mit „schedule"', () => {
    expect(callers.filter((f) => /trigger: 'manual'/.test(f.content)).map((f) => f.path)).toEqual([
      'subscriptions/subscription.service.ts',
    ]);
    expect(callers.filter((f) => /trigger: 'schedule'/.test(f.content)).map((f) => f.path)).toEqual([
      'schedule/schedule.service.ts',
    ]);
    // „registration" (Testphase nach Bestätigung, Freigabe/Absage laufen als „manual" im selben Dienst) kann
    // `exempt` nicht setzen und steht nur im Abo-Dienst.
    expect(callers.filter((f) => /trigger: 'registration'/.test(f.content)).map((f) => f.path)).toEqual([
      'subscriptions/subscription.service.ts',
    ]);
    // „payment" (Pause nach vermerkter Zahlung aufheben) steht nur im PauseService, der als Ziel nur paying und paused kennt.
    expect(callers.filter((f) => /trigger: 'payment'/.test(f.content)).map((f) => f.path)).toEqual([
      'subscriptions/pause.service.ts',
    ]);
    const pause = files.find((f) => f.path === 'subscriptions/pause.service.ts')!.content;
    expect([...pause.matchAll(/afterStatus: '(\w+)'/g)].map((m) => m[1]).sort()).toEqual(['paused', 'paying']);
    // Jeder Aufrufer nennt seinen Auslöser; es gibt keine weiteren.
    expect(callers.map((f) => f.path).sort()).toEqual([
      'schedule/schedule.service.ts',
      'subscriptions/pause.service.ts',
      'subscriptions/subscription.service.ts',
    ]);
  });

  it('grobe Textregel: Abos werden nur in der Allowlist geschrieben, außerhalb nur gelesen und nie per Roh-SQL berührt', () => {
    // `test-support` ist Prüfhilfe und wird nicht ins Image gebaut (build-content.spec.ts).
    const writers = scanWrites(files.filter((f) => !f.path.startsWith('test-support/')));
    expect(writers.outside).toEqual([]);
    // `cli/import-soziolog.ts` steht hier nicht: `phase` steht in `subscriptionData()`, nicht im `create`-Aufruf. Die Gegenprüfung
    // unten sichert nur diese eine Zeile; dass der Importer nie `exempt` schreibt, sichert der erste Test (jede quotierte
    // exempt-Nennung im Importer), und ein `phase` im `create`-Aufruf fiele hier über die erwartete Liste auf.
    expect(writers.withPhase.sort()).toEqual([
      'companies/status-change.ts:updateMany',
      'prisma/demo-seed.ts:create',
      'public/public.service.ts:create',
      'subscriptions/subscription.service.ts:create',
      // `confirmAttach`: das Abo einer bekannten Adresse entsteht erst nach dem Klick, nur als Anfrage oder Demo.
      'subscriptions/subscription.service.ts:create',
    ]);
    const importer = files.find((f) => f.path === 'cli/import-soziolog.ts')!.content;
    expect(importer).toMatch(/phase: mapped\('Organisation', o\.id, PHASE, o\.status\)/);
    expect(importer).not.toMatch(/exempt/);
    // Die Anlage im Abo-Dienst kennt nur Anfrage und Demo.
    const service = files.find((f) => f.path === 'subscriptions/subscription.service.ts')!.content;
    expect(service).toContain("phase !== 'inquiry' && phase !== 'demo'");
    expect(files.find((f) => f.path === 'public/public.service.ts')!.content).toContain("phase: kind === 'demo' ? 'demo' : 'inquiry'");
  });

  it('Gegenprobe der groben Textregel: Alias, Klammerzugriff, Variable, Verschachtelung und Roh-SQL fallen auf, Lesen nicht', () => {
    const probe = (content: string, path = 'andere/datei.ts') => scanWrites([{ path, content }]).outside;
    expect(probe('await tx.subscription.update({ where: { id }, data: { phase } });')).not.toEqual([]);
    expect(probe('await tx.subscription.update({ where: { id }, data });')).not.toEqual([]);
    expect(probe('const s = tx.subscription; await s.update({ data: { phase } });')).not.toEqual([]);
    expect(probe("await tx['subscription'].update({ data: { phase } });")).not.toEqual([]);
    expect(probe('await tx["subscription"].updateMany({ data: { phase } });')).not.toEqual([]);
    expect(probe('const { subscription } = tx; await subscription.update({});')).not.toEqual([]);
    expect(probe('company.update({ data: { subscriptions: { updateMany: { data: { phase } } } } })')).not.toEqual([]);
    expect(probe('await tx.$executeRaw`UPDATE "Subscription" SET "phase" = ${p}`;')).not.toEqual([]);
    expect(probe("await tx.$executeRawUnsafe('UPDATE \"Subscription\" SET phase = 1');")).not.toEqual([]);
    expect(probe('await tx.$executeRawUnsafe("UPDATE Subscription SET phase = 1");')).not.toEqual([]);
    expect(probe("await tx.$queryRawUnsafe(`SELECT 1 FROM 'Subscription'`);")).not.toEqual([]);
    // Je Datei nur die eingetragene Operation: company.service.ts darf löschen, sonst nichts.
    const company = 'companies/company.service.ts';
    expect(probe('await tx.$executeRaw`UPDATE "Subscription" SET "phase" = ${p}`;', company)).not.toEqual([]);
    expect(probe('await tx.subscription.update({ data: { phase } });', company)).not.toEqual([]);
    expect(probe('const s = tx.subscription;', company)).not.toEqual([]);
    expect(probe('await tx.subscription.deleteMany({ where: { companyId: id } });', company)).toEqual([]);
    // Erlaubt: lesen, Relationen und fremdes Roh-SQL.
    expect(probe('await tx.subscription.findMany({ where: { phase } }); const n = row.subscription.company.name;')).toEqual([]);
    expect(probe('await this.prisma.subscription.count();')).toEqual([]);
    expect(probe('await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${x.subscription.companyId}`;')).toEqual([]);
  });

  it('der Zeitplan kennt als Ziel nur paying', () => {
    const schedule = files.find((f) => f.path === 'schedule/schedule.service.ts')!.content;
    expect([...schedule.matchAll(/afterStatus: '(\w+)'/g)].map((m) => m[1])).toEqual(['paying']);
  });
});
