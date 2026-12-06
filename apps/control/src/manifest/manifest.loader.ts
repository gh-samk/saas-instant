import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync } from 'fs';
import { basename, extname, join } from 'path';
import { parse as parseYaml } from 'yaml';
import { ManifestError, type AdminManifest, type AppManifest } from './manifest.types';
import { loadIcon, type AppIcon } from './icon';
import { checkAppSettings } from './sections/app';
import { checkAdminBilling, checkAppBilling } from './sections/billing';
import { checkMail, SENDER_NAME } from './sections/mail';
import { checkProduct } from './sections/product';
import { checkAdminProvisioning, checkProvisioning } from './sections/provisioning';
import { checkUi } from './sections/ui';
import { isObject, sectionAsObject, textField, type ErrorList } from './validation';

export const MANIFEST_DIR_PRESET = './manifests';
/** Verwaltungs-Manifest: `<MANIFEST_DIR>/admin.yaml` (auch .yml, .json). */
export const ADMIN_FILE_NAME = 'admin';
/** App-Manifeste: `<MANIFEST_DIR>/apps/<slug>.yaml` (auch .yml, .json). */
export const APPS_DIR_NAME = 'apps';
const FILE_EXTENSIONS = ['.yaml', '.yml', '.json'];

const ADMIN_SECTIONS = ['mail', 'billing', 'provisioning', 'ui'];
const APP_SECTIONS = ['product', 'mail', 'billing', 'provisioning', 'app'];

function rootObject(raw: unknown, sections: string[], source: string, error: ErrorList): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) throw new ManifestError(source, ['Wurzel: muss ein Objekt sein']);
  for (const k of Object.keys(raw)) {
    if (!sections.includes(k)) {
      error.push(`${k}: unbekannter Abschnitt (erlaubt: ${sections.join(', ')})`);
    }
  }
  return raw;
}

/** Validiert ein bereits geparstes Verwaltungs-Manifest. Wirft ManifestError mit allen Fehlern. */
export function checkAdminManifest(raw: unknown, source = 'inline'): AdminManifest {
  const error: ErrorList = [];
  const root = rootObject(raw, ADMIN_SECTIONS, source, error);
  const manifest: AdminManifest = {
    mail: checkMail(root['mail'], error),
    billing: checkAdminBilling(root['billing'], error),
    provisioning: checkAdminProvisioning(root['provisioning'], error),
    ui: checkUi(root['ui'], error),
  };
  if (error.length > 0) throw new ManifestError(source, error);
  return manifest;
}

/** Validiert ein bereits geparstes App-Manifest. Wirft ManifestError mit allen Fehlern. */
export function checkAppManifest(raw: unknown, source = 'inline'): AppManifest {
  const error: ErrorList = [];
  const root = rootObject(raw, APP_SECTIONS, source, error);
  const product = checkProduct(root['product'], error);
  const mail = sectionAsObject(root['mail'], 'mail', error);
  const manifest: AppManifest = {
    product,
    // EINE Namensquelle: Ohne eigenen `mail.senderName` heißt der Absender wie die App.
    mail: { senderName: textField(mail, 'senderName', 'mail', product.name, error, { notEmpty: true, ...SENDER_NAME }) },
    billing: checkAppBilling(root['billing'], error),
    provisioning: checkProvisioning(root['provisioning'], error),
    app: checkAppSettings(root['app'], error),
  };
  if (error.length > 0) throw new ManifestError(source, error);
  return manifest;
}

/** Neutrale Vorgaben des Verwaltungs-Manifests (alle Abschnitte leer geprüft). */
export function adminPresets(): AdminManifest {
  return checkAdminManifest({}, 'Vorgaben');
}

export interface LoadedApp {
  manifest: AppManifest;
  /** Dateiinhalt, wie er auf der Platte steht (wird in `App.manifestText` gespiegelt). */
  text: string;
  path: string;
  /** Das Icon aus `product.icon`, schon geprüft und gelesen; `null` ohne Angabe. */
  icon: AppIcon | null;
}

export interface LoadResult {
  admin: AdminManifest;
  apps: LoadedApp[];
  /** Verzeichnis, aus dem geladen wurde; null = es fehlte, Vorgaben. */
  loadedFrom: string | null;
}

function readNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function readFile(path: string): { raw: unknown; text: string } {
  try {
    // O_NOFOLLOW: Auch ein nach dem Auflisten untergeschobener Symlink wird nicht gelesen.
    const text = readNoFollow(path);
    const raw = extname(path).toLowerCase() === '.json' ? JSON.parse(text) : parseYaml(text);
    return { raw, text };
  } catch (e) {
    throw new ManifestError(path, [`Datei lässt sich nicht lesen: ${(e as Error).message}`]);
  }
}

function entryKind(path: string): 'missing' | 'link' | 'other' {
  try {
    return lstatSync(path).isSymbolicLink() ? 'link' : 'other';
  } catch {
    return 'missing';
  }
}

/**
 * Manifestdateien eines Verzeichnisses, sortiert. Symbolische Verknüpfungen
 * werden nicht gefolgt, sondern als Fehler gemeldet (kein stilles Überspringen).
 */
function filesIn(dir: string, problems: string[]): string[] {
  const kind = entryKind(dir);
  if (kind === 'missing') return [];
  if (kind === 'link') {
    problems.push(`${dir}: ist eine symbolische Verknüpfung; sie wird nicht gefolgt`);
    return [];
  }
  const names: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!FILE_EXTENSIONS.includes(extname(e.name).toLowerCase())) continue;
    if (e.isSymbolicLink()) {
      problems.push(`${join(dir, e.name)}: ist eine symbolische Verknüpfung; sie wird nicht gefolgt (Datei direkt ablegen)`);
    } else if (e.isFile()) {
      names.push(e.name);
    }
  }
  return names.sort();
}

/**
 * Lädt das Manifestverzeichnis. Ungültige Dateien werden gesammelt gemeldet
 * (ein Fehler je Datei mit Pfad); fehlt das Verzeichnis, gelten neutrale
 * Vorgaben ohne App.
 */
export function loadManifestDir(dir: string): LoadResult {
  const dirKind = entryKind(dir);
  if (dirKind === 'missing') return { admin: adminPresets(), apps: [], loadedFrom: null };
  if (dirKind === 'link') {
    throw new ManifestError(dir, [`${dir}: ist eine symbolische Verknüpfung; sie wird nicht gefolgt`]);
  }
  const problems: string[] = [];
  const collect = (path: string, e: unknown): void => {
    if (!(e instanceof ManifestError)) throw e;
    problems.push(...e.error.map((m) => `${path}: ${m}`));
  };

  let admin = adminPresets();
  const adminFiles = filesIn(dir, problems).filter((f) => basename(f, extname(f)) === ADMIN_FILE_NAME);
  if (adminFiles.length > 1) {
    problems.push(`${dir}: mehrere Verwaltungs-Manifeste (${adminFiles.join(', ')}); es darf nur eines geben`);
  }
  const adminFile = adminFiles[0];
  if (adminFile && adminFiles.length === 1) {
    const path = join(dir, adminFile);
    try {
      admin = checkAdminManifest(readFile(path).raw, path);
    } catch (e) {
      collect(path, e);
    }
  }

  const apps: LoadedApp[] = [];
  const appsDir = join(dir, APPS_DIR_NAME);
  for (const file of filesIn(appsDir, problems)) {
    const path = join(appsDir, file);
    try {
      const { raw, text } = readFile(path);
      const manifest = checkAppManifest(raw, path);
      if (basename(file, extname(file)) !== manifest.product.slug) {
        throw new ManifestError(path, [
          `Dateiname muss zu product.slug passen ("${manifest.product.slug}${extname(file)}")`,
        ]);
      }
      if (apps.some((a) => a.manifest.product.slug === manifest.product.slug)) {
        throw new ManifestError(path, [`product.slug "${manifest.product.slug}" kommt doppelt vor`]);
      }
      let icon: AppIcon | null = null;
      if (manifest.product.icon !== undefined) {
        try {
          icon = loadIcon(dir, manifest.product.icon);
        } catch (e) {
          throw new ManifestError(path, [`product.icon: ${(e as Error).message}`]);
        }
      }
      apps.push({ manifest, text, path, icon });
    } catch (e) {
      collect(path, e);
    }
  }
  if (problems.length > 0) throw new ManifestError(dir, problems);
  // EINE Reihenfolge für „Standard-App“: nach Slug, nicht nach Dateiname ("crm-pro.yaml" < "crm.yaml").
  apps.sort((a, b) => (a.manifest.product.slug < b.manifest.product.slug ? -1 : 1));
  return { admin, apps, loadedFrom: dir };
}
