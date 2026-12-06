import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

/**
 * KEIN ANBIETERNAME AUSSERHALB SEINES ORDNERS.
 *
 * Die Verwaltung kennt den Anbieter nur über die Schnittstelle `Provisioner`
 * und die `ProvisionerRegistry`. Dieser Test hält das am Quelltext fest:
 * außerhalb von `src/coolify/` darf kein BEZEICHNER (Variable, Klasse, Methode,
 * Eigenschaft) und kein bezeichnerartiger Zeichenketten-Wert (ohne Leerzeichen:
 * Audit-Aktionen, Statuswerte, Importpfade, Dateinamen) `coolify` enthalten.
 * Groß-/Kleinschreibung ist egal.
 *
 * NICHT geprüft werden Kommentare und sichtbare Texte (Zeichenketten mit
 * Leerzeichen, i18n): Dort darf der Name des Anbieters stehen.
 *
 * Die Ausnahmen unten sind abschließend. Jede muss begründet sein und
 * tatsächlich gebraucht werden (der Test fällt, wenn eine überflüssig wird).
 */

const SRC = __dirname;

interface Exception {
  /** Pfad relativ zu `src/` (Teilstring) oder `*` für jede Datei. */
  file: string;
  /** Der gefundene Text muss vollständig passen. */
  text: RegExp;
  reason: string;
}

const EXCEPTIONS: Exception[] = [
  {
    file: 'app.module.ts',
    text: /^(CoolifyModule|\.\/coolify\/coolify\.module)$/,
    reason: 'Die einzige Stelle, an der der Anbieter in die Anwendung eingehängt wird.',
  },
  {
    file: 'test-support/provider-mock.ts',
    text: /^(Coolify(Application|Client|Deployment|Provisioner)|\.\.\/coolify\/coolify\.(types|provisioner)|coolify)$/,
    reason: 'Die Attrappe der Coolify-API und der Provisioner darüber — Prüfcode, nicht im Artefakt.',
  },
  {
    file: '*',
    text: /^CONTROL_COOLIFY_[A-Z_]+$/,
    reason: 'Namen der Umgebungsvariablen des Anbieters (Betreiber-Schnittstelle, unverändert).',
  },
  {
    file: '*',
    text: /(^|\/)docker-compose\.(control\.)?coolify\.yml$/,
    reason: 'Dateiname der ausgelieferten Compose-Datei für diesen Anbieter.',
  },
];

function sourceFiles(folder: string = SRC): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return path === join(SRC, 'coolify') ? [] : sourceFiles(path);
    // Diese Datei nennt den Namen, um ihn zu suchen.
    return /\.(ts|tsx)$/.test(entry.name) && path !== __filename ? [path] : [];
  });
}

interface Hit {
  file: string;
  line: number;
  text: string;
}

/** Alle Bezeichner und bezeichnerartigen Zeichenketten mit `coolify` in einem Quelltext. */
export function findProviderNames(file: string, source: string): Hit[] {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, kind);
  const hits: Hit[] = [];
  const add = (node: ts.Node, text: string) => {
    if (!/coolify/i.test(text)) return;
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    hits.push({ file, line, text });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) add(node, node.text);
    else if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      !/\s/.test(node.text)
    ) {
      add(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return hits;
}

const isAllowed = (hit: Hit, path: string): Exception | undefined =>
  EXCEPTIONS.find((e) => (e.file === '*' || path.includes(e.file)) && e.text.test(hit.text));

describe('Kein Anbietername außerhalb von src/coolify/', () => {
  const found = sourceFiles().flatMap((file) =>
    findProviderNames(file, readFileSync(file, 'utf8')).map((hit) => ({
      ...hit,
      path: relative(SRC, file),
    })),
  );

  it('findet überhaupt Dateien (sonst prüft der Test nichts)', () => {
    expect(sourceFiles().length).toBeGreaterThan(100);
  });

  it('hat keinen Bezeichner und keinen bezeichnerartigen Wert mit „coolify"', () => {
    const open = found.filter((hit) => isAllowed(hit, hit.path) === undefined);
    expect(open.map((h) => `${h.path}:${h.line} ${h.text}`)).toEqual([]);
  });

  it('braucht jede Ausnahme tatsächlich', () => {
    for (const exception of EXCEPTIONS) {
      const used = found.some(
        (hit) => isAllowed(hit, hit.path) === exception,
      );
      expect({ exception: exception.reason, used }).toEqual({ exception: exception.reason, used: true });
    }
  });

  it('schlägt an (Gegenprobe): Bezeichner und Werte werden gefunden, Kommentare und Texte nicht', () => {
    const sample = [
      'const coolifyClient = 1; // CoolifyKommentar',
      "const kind = 'without_coolify_application';",
      "const message = 'Bitte in Coolify nachsehen';",
      'const url = `${base}/coolify-pfad/${id}`;',
      '/* Coolify im Kommentar */',
    ].join('\n');
    expect(findProviderNames('x.ts', sample).map((h) => h.text)).toEqual([
      'coolifyClient',
      'without_coolify_application',
      '/coolify-pfad/',
    ]);
  });
});
