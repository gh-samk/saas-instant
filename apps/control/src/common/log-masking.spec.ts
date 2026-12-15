import { maskUrl, maskLinksIn, MASK } from './log-masking';

describe('maskiereUrl (Verwaltung)', () => {
  it('lässt URLs ohne Query unverändert', () => {
    expect(maskUrl('/api/companies')).toBe('/api/companies');
  });

  /**
   * Der Kern: Der Bestätigungs-Token trägt sein Geheimnis im PFAD, nicht im
   * Query. Eine reine Query-Maskierung liesse ihn durch.
   */
  it('maskiert den Bestätigungs-Token im Pfad', () => {
    expect(maskUrl('/api/registration/confirm/abc123')).toBe(
      `/api/registration/confirm/${MASK}`,
    );
  });

  it('maskiert auch ohne das /api-Prefix', () => {
    expect(maskUrl('/registration/confirm/abc123')).toBe(
      `/registration/confirm/${MASK}`,
    );
  });

  it('behält an, was hinter dem Token folgt', () => {
    expect(maskUrl('/api/registration/confirm/abc123/mehr')).toBe(
      `/api/registration/confirm/${MASK}/mehr`,
    );
  });

  it('lässt den Pfad ohne Token in Ruhe', () => {
    expect(maskUrl('/api/registration/confirm')).toBe(
      '/api/registration/confirm',
    );
    expect(maskUrl('/api/registration/confirm/')).toBe(
      '/api/registration/confirm/',
    );
  });

  it('maskiert den Bestätigungslink der neuen Kontaktadresse (Pfad, Referer und Mail-Protokoll)', () => {
    expect(maskUrl('/api/organisation/confirm/abc123')).toBe(`/api/organisation/confirm/${MASK}`);
    expect(maskUrl('/organisation/confirm/abc123/mehr')).toBe(`/organisation/confirm/${MASK}/mehr`);
    expect(maskLinksIn('Klick: https://verwaltung.example.com/api/organisation/confirm/abc123 danke')).toBe(
      `Klick: https://verwaltung.example.com/api/organisation/confirm/${MASK} danke`,
    );
  });

  it('maskiert Geheimnisse im Query-String', () => {
    expect(maskUrl('/x?token=geheim')).toBe(`/x?token=${MASK}`);
    expect(maskUrl('/x?code=geheim')).toBe(`/x?code=${MASK}`);
  });

  it('maskiert unabhängig von der Groß-/Kleinschreibung des Namens', () => {
    expect(maskUrl('/x?Token=geheim')).toBe(`/x?Token=${MASK}`);
  });

  it('lässt harmlose Parameter stehen und maskiert nur den Token', () => {
    expect(maskUrl('/api/x?seite=2&token=geheim&sortierung=datum')).toBe(
      `/api/x?seite=2&token=${MASK}&sortierung=datum`,
    );
  });

  it('kommt mit leerem Wert, fehlendem Gleichheitszeichen und leerem Query zurecht', () => {
    expect(maskUrl('/x?token=')).toBe(`/x?token=${MASK}`);
    expect(maskUrl('/x?token')).toBe('/x?token');
    expect(maskUrl('/x?')).toBe('/x?');
  });

  it('maskiert Pfad und Query zugleich', () => {
    expect(maskUrl('/api/registration/confirm/abc?token=xyz')).toBe(
      `/api/registration/confirm/${MASK}?token=${MASK}`,
    );
  });

  it('verwechselt ähnlich beginnende Pfade nicht mit dem Bestätigungslink', () => {
    expect(maskUrl('/api/registrations/abc123')).toBe('/api/registrations/abc123');
  });
});
