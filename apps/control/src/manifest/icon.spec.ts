import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ICON_MAX_BYTES, loadIcon } from './icon';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'icon-root-'));
  outside = mkdtempSync(join(tmpdir(), 'icon-out-'));
  mkdirSync(join(root, 'icons'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('App-Icon aus dem Manifest', () => {
  it('liest ein PNG und ein harmloses SVG mit dem richtigen Typ', () => {
    writeFileSync(join(root, 'icons/a.png'), PNG);
    writeFileSync(join(root, 'icons/b.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
    expect(loadIcon(root, 'icons/a.png').mime).toBe('image/png');
    expect(loadIcon(root, 'icons/b.svg').mime).toBe('image/svg+xml');
  });

  it.each(['../x.png', '/etc/x.png', 'icons/a.gif', 'icons/a.png.exe'])('lehnt den Pfad %s ab', (path) => {
    expect(() => loadIcon(root, path)).toThrow(/relativ zu MANIFEST_DIR/);
  });

  it('lehnt zu große Dateien und falschen Inhalt ab', () => {
    writeFileSync(join(root, 'icons/gross.png'), Buffer.concat([PNG, Buffer.alloc(ICON_MAX_BYTES)]));
    expect(() => loadIcon(root, 'icons/gross.png')).toThrow(/größer/);
    writeFileSync(join(root, 'icons/falsch.png'), 'kein Bild');
    expect(() => loadIcon(root, 'icons/falsch.png')).toThrow(/Inhalt passt nicht/);
  });

  it('lehnt SVG mit Skript oder Ereignis-Attribut ab', () => {
    writeFileSync(join(root, 'icons/s1.svg'), '<svg><script>alert(1)</script></svg>');
    writeFileSync(join(root, 'icons/s2.svg'), '<svg onload="alert(1)"></svg>');
    writeFileSync(join(root, 'icons/s3.svg'), '<svg xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>');
    writeFileSync(join(root, 'icons/s4.svg'), '<svg><a href="&#106;avascript:alert(1)"><rect/></a></svg>');
    expect(() => loadIcon(root, 'icons/s1.svg')).toThrow(/Skript/);
    expect(() => loadIcon(root, 'icons/s2.svg')).toThrow(/Skript/);
    expect(() => loadIcon(root, 'icons/s3.svg')).toThrow(/Skript/);
    expect(() => loadIcon(root, 'icons/s4.svg')).toThrow(/Skript/);
  });

  it('folgt keinem Symlink, weder an der Datei noch an einem Verzeichnis', () => {
    writeFileSync(join(outside, 'geheim.png'), PNG);
    symlinkSync(join(outside, 'geheim.png'), join(root, 'icons/link.png'));
    expect(() => loadIcon(root, 'icons/link.png')).toThrow(/symbolische Verknüpfung/);
    symlinkSync(outside, join(root, 'linkdir'));
    expect(() => loadIcon(root, 'linkdir/geheim.png')).toThrow(/symbolische Verknüpfung/);
  });
});
