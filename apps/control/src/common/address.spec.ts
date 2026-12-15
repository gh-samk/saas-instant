import {
  isPlausibleAddress,
  normalizeAddress,
} from './address';

describe('Adressen normalisieren', () => {
  it('macht aus Schreibweisen dieselbe Adresse', () => {
    expect(normalizeAddress('  Anna@Example.COM ')).toBe('anna@example.com');
  });

  /**
   * Ohne diese Zurückhaltung legte die Normalisierung fremde Postfächer
   * zusammen: „a.b@example.com" und „ab@example.com" sind bei den allermeisten
   * Servern zwei verschiedene Menschen.
   */
  it('lässt Punkte und Plus-Zusätze im lokalen Teil unangetastet', () => {
    expect(normalizeAddress('a.b+news@example.com')).toBe('a.b+news@example.com');
  });

  it('erkennt offensichtlich unbrauchbare Adressen', () => {
    expect(isPlausibleAddress('anna@example.com')).toBe(true);
    expect(isPlausibleAddress('anna@example')).toBe(false);
    expect(isPlausibleAddress('anna example.com')).toBe(false);
    expect(isPlausibleAddress('a@b.c')).toBe(false);
  });
});
