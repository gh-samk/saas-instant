import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ORGANISATION_FIELDS,
  documentFromFlat,
  flatFromDocument,
  maskIban,
  mergeFlat,
  validateOrganisation,
  type Flat,
} from './organisation';

const schema = JSON.parse(readFileSync(join(__dirname, '../../../docs/contract/organisation.v1.json'), 'utf8'));
const empty = (): Flat => Object.fromEntries(ORGANISATION_FIELDS.map((f) => [f.path, null]));
const state = (values: Flat = {}): Flat => ({ ...empty(), ...values });

describe('Schema-Datei', () => {
  it('kennt genau die Felder der Feldliste und verlangt nur contact.email', () => {
    const paths: string[] = [];
    const walk = (node: { properties?: Record<string, unknown> }, prefix: string[]) => {
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        const c = child as { properties?: Record<string, unknown> };
        if (c.properties && prefix.length < 2) walk(c, [...prefix, key]);
        else paths.push([...prefix, key].join('.'));
      }
    };
    walk(schema, []);
    const known = ORGANISATION_FIELDS.map((f) => f.path);
    for (const p of known) expect(paths).toContain(p);
    expect(schema.required).toEqual(['schemaVersion', 'contact']);
    expect(schema.properties.contact.required).toEqual(['email']);
  });
});

describe('validateOrganisation', () => {
  const valid = documentFromFlat(state({ 'contact.email': 'a@b.de', 'organisation.name': 'Verein' }), { changedBy: null, changedAt: null });

  it('nimmt ein gültiges Dokument an', () => {
    expect(validateOrganisation(valid, 'toApp')).toEqual([]);
    expect(validateOrganisation(valid, 'fromApp')).toEqual([]);
  });
  it('verlangt die Kontakt-E-Mail', () => {
    const doc = documentFromFlat(state(), { changedBy: null, changedAt: null });
    expect(validateOrganisation(doc, 'fromApp')).toContain('contact.email: ist Pflicht.');
  });
  it('verbietet die volle IBAN in einer Anfrage an die Instanz, erlaubt sie in der Antwort', () => {
    const doc = { ...valid, payment: { ...valid.payment, iban: 'DE89370400440532013000' } };
    expect(validateOrganisation(doc, 'toApp')).toContain('payment.iban: darf in einer Anfrage an eine Instanz nie stehen.');
    expect(validateOrganisation(doc, 'fromApp')).toEqual([]);
  });
  it('weist falsche Typen und unbekannte Eigenschaften ab', () => {
    expect(validateOrganisation({ ...valid, extra: 1 }, 'fromApp')).toContain('extra: unbekannte Eigenschaft.');
    const bad = { ...valid, contact: { ...valid.contact, email: 'kein-mail' } };
    expect(validateOrganisation(bad, 'fromApp')).toContain('contact.email: keine gültige E-Mail-Adresse.');
  });
});

describe('Dokument und flacher Stand', () => {
  it('trägt in Richtung App nie eine volle IBAN', () => {
    const flat = flatFromDocument({ contact: { email: 'a@b.de' }, payment: { iban: 'DE89 3704 0044 0532 0130 00' } });
    expect(flat['payment.iban']).toBe('••••3000');
    const text = JSON.stringify(documentFromFlat(flat, { changedBy: null, changedAt: null }));
    expect(text).not.toContain('DE89');
    expect(text).not.toContain('"iban"');
    expect(text).toContain('"ibanMasked":"••••3000"');
  });
  it('maskiert kurze Werte zu null', () => {
    expect(maskIban('DE12')).toBeNull();
  });
});

describe('mergeFlat', () => {
  const base = state({ 'organisation.name': 'Alt', 'address.city': 'Köln', 'contact.email': 'a@b.de' });

  it('übernimmt eine Änderung der Instanz ohne Konflikt', () => {
    const r = mergeFlat(base, { ...base, 'address.city': 'Bonn' }, base, 2, 1);
    expect(r.merged['address.city']).toBe('Bonn');
    expect(r.conflicts).toEqual([]);
    expect(r.adopted).toEqual(['address.city']);
  });
  it('behält die Änderung der Verwaltung, wenn die Instanz das Feld nicht anfasste', () => {
    const r = mergeFlat(base, base, { ...base, 'organisation.name': 'Neu' }, 2, 1);
    expect(r.merged['organisation.name']).toBe('Neu');
    expect(r.adopted).toEqual([]);
  });
  it('führt Änderungen an verschiedenen Feldern zusammen', () => {
    const r = mergeFlat(base, { ...base, 'address.city': 'Bonn' }, { ...base, 'organisation.name': 'Neu' }, 2, 1);
    expect(r.merged['address.city']).toBe('Bonn');
    expect(r.merged['organisation.name']).toBe('Neu');
    expect(r.conflicts).toEqual([]);
  });
  it('lässt bei Konflikt am selben Feld die spätere Änderung gewinnen und nennt die überschriebene', () => {
    const theirs = { ...base, 'address.city': 'Bonn' };
    const ours = { ...base, 'address.city': 'Essen' };
    const later = mergeFlat(base, theirs, ours, 20, 10);
    expect(later.merged['address.city']).toBe('Bonn');
    expect(later.conflicts).toEqual([{ unit: 'address.city', winner: 'instance', overwritten: { 'address.city': 'Essen' } }]);
    const earlier = mergeFlat(base, theirs, ours, 10, 20);
    expect(earlier.merged['address.city']).toBe('Essen');
    expect(earlier.conflicts[0]).toMatchObject({ winner: 'hub', overwritten: { 'address.city': 'Bonn' } });
  });
  it('gleicht das Mandat nur als Ganzes ab', () => {
    const theirs = { ...base, 'payment.iban': '••••1111', 'payment.mandate.reference': 'M-2' };
    const ours = { ...base, 'payment.mandate.reference': 'M-1' };
    const r = mergeFlat(base, theirs, ours, 20, 10);
    expect(r.merged['payment.iban']).toBe('••••1111');
    expect(r.merged['payment.mandate.reference']).toBe('M-2');
    expect(r.conflicts[0].unit).toBe('payment.mandate');
  });
  it('Startstand: die Verwaltung füllt leere Instanzfelder und gewinnt bei abweichenden Werten, wenn keine Seite einen Zeitpunkt hat', () => {
    const ours = state({ 'organisation.name': 'Hub GmbH', 'address.city': 'Essen' });
    const theirs = state({ 'address.city': 'Bonn' });
    // Keine Seite hat einen Zeitpunkt (0 zu 0): die Verwaltung gewinnt.
    const noTime = mergeFlat(null, theirs, ours, 0, 0);
    expect(noTime.merged['organisation.name']).toBe('Hub GmbH');
    expect(noTime.merged['address.city']).toBe('Essen');
    expect(noTime.adopted).toEqual([]);
    // Danach entscheidet der spätere Zeitpunkt.
    expect(mergeFlat(null, theirs, ours, 5, 0).merged['address.city']).toBe('Bonn');
    expect(mergeFlat(null, theirs, ours, 0, 5).merged['address.city']).toBe('Essen');
  });
  it('behandelt einen fehlenden Ausgangsstand wie lauter leere Felder', () => {
    const r = mergeFlat(null, state({ 'organisation.name': 'X' }), state(), 2, 1);
    expect(r.merged['organisation.name']).toBe('X');
  });
});

describe('Datumsfelder werden als Kalendertag geprüft', () => {
  const doc = (changes: Record<string, string>) => {
    const base = documentFromFlat(state({ 'contact.email': 'a@example.com' }), { changedBy: null, changedAt: null });
    return { ...base, payment: { ...base.payment, mandate: { ...base.payment.mandate, ...changes } } };
  };

  it.each([
    ['signedOn', '2026-02-30'],
    ['signedOn', '2026-13-01'],
    ['signedOn', '2026-00-10'],
    ['grantedAt', '2026-02-30T10:00:00Z'],
    ['grantedAt', '2026-04-31T10:00:00Z'],
    ['grantedAt', '2026-01-01T25:00:00Z'],
  ])('lehnt %s = %s ab', (field, value) => {
    expect(validateOrganisation(doc({ [field]: value }), 'fromApp').length).toBeGreaterThan(0);
  });

  it('nimmt echte Tage an, auch den 29. Februar eines Schaltjahres', () => {
    expect(validateOrganisation(doc({ signedOn: '2028-02-29', grantedAt: '2028-02-29T10:00:00Z' }), 'fromApp')).toEqual([]);
    expect(validateOrganisation(doc({ signedOn: '2027-02-29' }), 'fromApp').length).toBeGreaterThan(0);
  });

  it('prüft auch meta.changedAt', () => {
    const base = documentFromFlat(state({ 'contact.email': 'a@example.com' }), { changedBy: null, changedAt: '2026-02-30T10:00:00Z' });
    expect(validateOrganisation(base, 'fromApp').length).toBeGreaterThan(0);
  });
});
