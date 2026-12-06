import { ICON_PATH_PATTERN } from '../icon';
import { sectionAsObject, textField, type ErrorList } from '../validation';

export interface ProductManifest {
  /** Anzeigename der App (Mails, Rechnungen, Oberfläche). */
  name: string;
  /** Kurzname für Dateinamen, Bezeichner und Präfixe (a-z, 0-9, Bindestrich). */
  slug: string;
  /** Optional: Pfad des App-Icons (png, svg, webp) relativ zu `MANIFEST_DIR`; fehlt er, zeigt die Oberfläche die Initialen. */
  icon?: string;
}

/** Name der Verwaltung, solange das Verwaltungs-Manifest keinen eigenen setzt. */
export const ADMIN_NAME_PRESET = 'SAAS Verwaltung';

/** Neutrale Angaben für Stellen ohne App (keine App-Manifeste geladen). */
export const PRODUCT_PRESET: ProductManifest = {
  name: ADMIN_NAME_PRESET,
  slug: 'saas-instant',
};

/** Platzhaltername des Beispiels (install.sh ohne --name): gilt nicht als eigener Name. */
export const EXAMPLE_PRODUCT_NAME = 'Mein Produkt';

/**
 * „Angebunden" heißt: Die Verwaltung trägt einen eigenen Namen (weder Vorgabe
 * noch Beispielname noch leer).
 */
export function isBound(name: string | null): boolean {
  const trimmed = (name ?? '').trim();
  return trimmed !== '' && trimmed !== ADMIN_NAME_PRESET && trimmed !== EXAMPLE_PRODUCT_NAME;
}

/** `product` eines App-Manifests: Name und Slug sind Pflicht. */
export function checkProduct(raw: unknown, error: ErrorList): ProductManifest {
  const o = sectionAsObject(raw, 'product', error);
  for (const key of ['name', 'slug']) {
    if (o[key] === undefined || o[key] === null) error.push(`product.${key}: fehlt`);
  }
  const icon = textField(o, 'icon', 'product', '', error, {
    pattern: ICON_PATH_PATTERN,
    patternHint: 'muss ein Pfad relativ zu MANIFEST_DIR sein, ohne "..", und auf .png, .svg oder .webp enden',
  });
  return {
    name: textField(o, 'name', 'product', '', error, { notEmpty: true }),
    slug: textField(o, 'slug', 'product', '', error, {
      pattern: /^[a-z0-9]+(-[a-z0-9]+)*$/,
      patternHint: 'nur Kleinbuchstaben, Ziffern und Bindestriche (z. B. "beispiel-app")',
    }),
    ...(icon !== '' ? { icon } : {}),
  };
}
