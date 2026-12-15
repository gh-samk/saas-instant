import type { MailBrand } from '@saas-instant/shared';
import type { AppManifest } from '../manifest/manifest.types';
import { appMailBrand, displayName } from './mail-brand';
import type { AppMailManifest } from '../manifest/sections/mail';
import { noAppBrand } from './layout/test-brand';

describe('displayName', () => {
  it('hängt Verwaltung an, wenn der Name nicht darauf endet', () => {
    expect(displayName('Beispielprodukt')).toBe('Beispielprodukt Verwaltung');
    expect(displayName('Beispielprodukt', '-')).toBe('Beispielprodukt-Verwaltung');
  });

  it('verdoppelt Verwaltung nicht', () => {
    expect(displayName('SAAS Verwaltung')).toBe('SAAS Verwaltung');
    expect(displayName('SAAS Verwaltung', '-')).toBe('SAAS Verwaltung');
    expect(displayName(' Foo-Verwaltung ')).toBe('Foo-Verwaltung');
  });
});

describe('appMailBrand', () => {
  const HOUSE: MailBrand = {
    name: 'Haus',
    details: ['Haus GmbH'],
    url: 'https://haus.example',
    links: [{ text: 'Impressum', url: 'https://haus.example/impressum' }],
  };
  const app = (mail: Partial<AppMailManifest>) =>
    ({ product: { name: 'Alpha', slug: 'alpha' }, mail: { ...noAppBrand('Alpha'), ...mail } }) as unknown as AppManifest;

  it('trägt ohne Markenwerte und ohne Icon trotzdem den Namen der App, nie den des Hauses', () => {
    expect(appMailBrand(app({}), null, HOUSE).name).toBe('Alpha');
  });

  it('nur die Farbe: App-Name und Farbe, Zeilen und Verweise bleiben die des Hauses', () => {
    expect(appMailBrand(app({ accentColor: '#2d5366' }), null, HOUSE)).toEqual({
      name: 'Alpha',
      details: ['Haus GmbH'],
      url: 'https://haus.example',
      links: HOUSE.links,
      accent: '#2d5366',
    });
  });

  it('eigene Zeilen und Rechtslinks ersetzen die des Hauses, die Webseite steht vorn, das Icon wird übernommen', () => {
    const b = appMailBrand(
      app({
        websiteUrl: 'https://alpha.example',
        legalLinks: [{ text: 'Impressum', url: 'https://alpha.example/impressum/' }],
        imprint: 'Anbieter Z\n\n Zeile 2 ',
      }),
      'https://v.example/api/apps/alpha/mail-icon.png',
      HOUSE,
    );
    expect(b?.details).toEqual(['Anbieter Z', 'Zeile 2']);
    expect(b?.links).toEqual([
      { text: 'alpha.example', url: 'https://alpha.example' },
      { text: 'Impressum', url: 'https://alpha.example/impressum/' },
    ]);
    expect(b?.iconUrl).toBe('https://v.example/api/apps/alpha/mail-icon.png');
  });

  it('allein ein Icon genügt für den App-Rahmen', () => {
    expect(appMailBrand(app({}), 'https://v.example/i.png', HOUSE).name).toBe('Alpha');
  });
});
