import { assertPublicAddress } from './public-address';

const ok = { nodeEnv: 'production', appUrl: 'https://verwaltung.example.com', rpId: 'verwaltung.example.com' };

describe('assertPublicAddress', () => {
  it('lässt gültige Werte und Nicht-Produktion durch', () => {
    expect(() => assertPublicAddress(ok)).not.toThrow();
    expect(() => assertPublicAddress({ ...ok, rpId: 'example.com' })).not.toThrow();
    expect(() => assertPublicAddress({ nodeEnv: 'development' })).not.toThrow();
    expect(() => assertPublicAddress({ nodeEnv: 'test', appUrl: '', rpId: '' })).not.toThrow();
  });

  it.each([
    ['leere URL (Coolify-Vorlage)', { appUrl: '' }],
    ['ungesetzte URL', { appUrl: undefined }],
    ['keine URL', { appUrl: 'verwaltung.example.com' }],
    ['http ohne COOKIE_SECURE=0', { appUrl: 'http://verwaltung.example.com' }],
    ['leere RP-ID', { rpId: '' }],
    ['RP-ID mit Schema', { rpId: 'https://verwaltung.example.com' }],
    ['RP-ID mit Port', { rpId: 'verwaltung.example.com:443' }],
    ['fremde RP-ID', { rpId: 'other.example.org' }],
    ['RP-ID ist nur ein Suffix ohne Punkt', { appUrl: 'https://xexample.com', rpId: 'example.com' }],
  ])('bricht ab: %s', (_name, change) => {
    expect(() => assertPublicAddress({ ...ok, ...change })).toThrow(/CONTROL_/);
  });

  it('erlaubt http nur mit COOKIE_SECURE=0', () => {
    expect(() =>
      assertPublicAddress({ nodeEnv: 'production', appUrl: 'http://192.168.1.5:8080', rpId: '192.168.1.5', cookieSecure: '0' }),
    ).not.toThrow();
  });
});
