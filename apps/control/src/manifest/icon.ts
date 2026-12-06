import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'fs';
import { extname, join, sep } from 'path';

/** Größenlimit eines App-Icons; ein Icon ist ein kleines Bild, kein Foto. */
export const ICON_MAX_BYTES = 256 * 1024;

export const ICON_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

export interface AppIcon {
  mime: string;
  data: Buffer;
}

/** Pfad im Manifest: relativ zu `MANIFEST_DIR`, ohne `..`, nur png, svg oder webp. */
export const ICON_PATH_PATTERN = /^(?!\/)(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,198}\.(png|svg|webp)$/i;

/** Aktives Skript im SVG: ein Icon wird nur als `<img>` gezeigt, aber auch ein direkter Aufruf soll nichts ausführen können. */
// `<svg:script>` (Namensraum-Präfix) zählt wie `<script>`; `&#` (numerische Entitäten) tarnt etwa `javascript:` und gilt nicht.
const SVG_ACTIVE = /<([a-z0-9_-]+:)?(script|foreignObject)|javascript:|&#|\son[a-z]+\s*=|<!ENTITY/i;

function hasMagic(mime: string, data: Buffer): boolean {
  if (mime === 'image/png') return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/webp') return data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP';
  return /<svg[\s>]/i.test(data.toString('utf8'));
}

/**
 * Liest ein Icon unterhalb von `root`. Wirft mit einer deutschen Meldung, wenn es nicht passt: kein Symlink (auch nicht
 * in einem Verzeichnis des Pfades), eine Datei, höchstens `ICON_MAX_BYTES`, Inhalt passt zur Endung, SVG ohne Skript.
 */
export function loadIcon(root: string, relative: string): AppIcon {
  const mime = ICON_MIME[extname(relative).toLowerCase()];
  if (mime === undefined || !ICON_PATH_PATTERN.test(relative)) {
    throw new Error('Pfad muss relativ zu MANIFEST_DIR liegen, ohne "..", und auf png, svg oder webp enden');
  }
  // Jeder Abschnitt des Pfades: ein Symlink in einem Verzeichnis führte sonst aus dem Manifestverzeichnis heraus.
  let current = root;
  for (const part of relative.split(sep === '\\' ? /[\\/]/ : '/')) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error(`${current}: ist eine symbolische Verknüpfung; sie wird nicht gefolgt`);
  }
  const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('ist keine Datei');
    if (stat.size > ICON_MAX_BYTES) throw new Error(`ist größer als ${ICON_MAX_BYTES / 1024} KiB`);
    const data = Buffer.alloc(stat.size);
    let read = 0;
    while (read < data.length) {
      const n = readSync(fd, data, read, data.length - read, read);
      if (n === 0) break;
      read += n;
    }
    if (!hasMagic(mime, data)) throw new Error('Inhalt passt nicht zur Dateiendung');
    if (mime === 'image/svg+xml' && SVG_ACTIVE.test(data.toString('utf8'))) throw new Error('SVG darf kein Skript und keine Ereignis-Attribute enthalten');
    return { mime, data };
  } finally {
    closeSync(fd);
  }
}
