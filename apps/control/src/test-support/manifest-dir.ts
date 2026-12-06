import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { ManifestService } from '../manifest/manifest.service';

/** Legt ein Manifestverzeichnis an; `files` sind Pfade relativ zum Verzeichnis (z. B. `apps/a.yaml`). */
export function manifestDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'manifest-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

/** Ein echter ManifestService, der aus `dir` lädt (MANIFEST_DIR gilt nur für den Aufruf). */
export function manifestServiceFor(dir: string): ManifestService {
  const before = process.env['MANIFEST_DIR'];
  process.env['MANIFEST_DIR'] = dir;
  try {
    return new ManifestService();
  } finally {
    if (before === undefined) delete process.env['MANIFEST_DIR'];
    else process.env['MANIFEST_DIR'] = before;
  }
}

/** Minimales App-Manifest als Dateitext. */
export function appManifestText(slug: string, extra = ''): string {
  return `product:\n  name: App ${slug}\n  slug: ${slug}\n${extra}`;
}
