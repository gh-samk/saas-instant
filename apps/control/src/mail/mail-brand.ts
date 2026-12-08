import { mailBrand, setMailBrand, type MailBrand } from '@saas-instant/shared';
import type { ManifestService } from '../manifest/manifest.service';
import type { AppManifest } from '../manifest/manifest.types';
import { registerMailManifest } from './sender';

/**
 * Überträgt Produktname und Mail-Abschnitt des Manifests in den Mailrahmen
 * (`@saas-instant/shared`) und in die Absenderauflösung (`absender.ts`).
 *
 * Aufgerufen beim Start durch das `MailModule`. Die Anbieterzeilen sind der
 * `imprint`-Text des Manifests, eine Zeile je Zeilenumbruch; die
 * `footer`-Zeilen stehen davor.
 */
const rows = (text: string | null): string[] =>
  (text ?? '')
    .split('\n')
    .map((z) => z.trim())
    .filter((z) => z !== '');

export function applyMailBrand(manifest: ManifestService): void {
  const mail = manifest.mail;
  registerMailManifest(mail);
  setMailBrand({
    name: manifest.product.name,
    details: [...rows(mail.footer), ...rows(mail.imprint)],
    url: mail.websiteUrl,
    links: mail.legalLinks,
  });
}

/**
 * Die Marke einer App für den Mailrahmen — oder `undefined`, wenn das Manifest keinen einzigen Markenwert setzt
 * (Akzentfarbe, Webseite, Rechtslinks, Fuß-/Impressumszeilen, PNG-Icon); dann bleibt es beim Rahmen des Hauses.
 * Gesetzte Werte ersetzen die des Hauses (Zeilen und Rechtslinks je als Ganzes); die Webseite steht als erster Verweis.
 * `iconUrl` ist die absolute https-Adresse des PNG-Icons oder `null` (kein Icon, kein PNG oder kein https).
 */
export function appMailBrand(app: AppManifest, iconUrl: string | null, house: MailBrand = mailBrand()): MailBrand | undefined {
  const m = app.mail;
  const lines = [...rows(m.footer), ...rows(m.imprint)];
  if (m.accentColor === null && m.websiteUrl === null && m.legalLinks.length === 0 && lines.length === 0 && iconUrl === null) {
    return undefined;
  }
  const legal = m.legalLinks.length > 0 ? m.legalLinks : house.links;
  return {
    name: app.product.name,
    details: lines.length > 0 ? lines : house.details,
    url: m.websiteUrl ?? house.url,
    links: m.websiteUrl === null ? legal : [{ text: new URL(m.websiteUrl).host, url: m.websiteUrl }, ...legal],
    ...(m.accentColor !== null ? { accent: m.accentColor } : {}),
    ...(iconUrl !== null ? { iconUrl } : {}),
  };
}

/**
 * Anzeigename der Verwaltung: hängt ' Verwaltung' nur an, wenn der Name nicht
 * schon auf 'Verwaltung' endet (sonst 'SAAS Verwaltung Verwaltung').
 */
export function displayName(name: string, joiner: ' ' | '-' = ' '): string {
  const trimmed = name.trim();
  return /(^|[\s-])Verwaltung$/i.test(trimmed) ? trimmed : `${trimmed}${joiner}Verwaltung`;
}
