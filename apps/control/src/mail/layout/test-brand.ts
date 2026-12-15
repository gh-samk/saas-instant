import { setMailBrand, type MailBrand } from '@saas-instant/shared';
import type { AppMailManifest } from '../../manifest/sections/mail';

/**
 * Eine ausgedachte Marke für Tests. Alle Werte gehören zu reservierten
 * Beispieldomänen (`example.com`); nichts davon ist ein echter Anbieter.
 */
export const TEST_BRAND: MailBrand = {
  name: 'Beispielprodukt',
  details: [
    'Beispiel GmbH, Musterweg 1, 12345 Musterstadt',
    'Sitz Musterstadt · Amtsgericht Musterstadt HRB 0000',
    'Geschäftsführer: Erika Mustermann',
    'USt-IdNr. DE000000000 · Telefon +49 000 0000000 · hallo@example.com',
  ],
  url: 'https://example.com',
  links: [
    { text: 'example.com', url: 'https://example.com' },
    { text: 'Impressum', url: 'https://example.com/impressum' },
    { text: 'Datenschutz', url: 'https://example.com/datenschutz' },
    { text: 'AGB', url: 'https://example.com/agb' },
  ],
};

/** Setzt `TEST_MARKE` als gültige Marke des Mailrahmens. */
export function setTestBrand(): void {
  setMailBrand(TEST_BRAND);
}

/** Mail-Abschnitt eines App-Manifests ohne Markenwerte (nur Absendername) — für Mocks. */
export const noAppBrand = (senderName: string): AppMailManifest => ({
  senderName,
  accentColor: null,
  websiteUrl: null,
  legalLinks: [],
  footer: null,
  imprint: null,
});

/** Ein Test-Manifest, das JEDE App kennt (Name = Testmarke, kein Absendername); für Tests, denen die App gleichgültig ist. */
export const anyAppManifest = {
  app: () => ({ product: { name: TEST_BRAND.name }, mail: noAppBrand('') }),
  icon: () => undefined,
} as unknown as import('../../manifest/manifest.service').ManifestService;
