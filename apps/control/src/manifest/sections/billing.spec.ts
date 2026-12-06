import { checkAdminBilling, checkAppBilling, DEFAULT_RETENTION_YEARS } from './billing';

describe('Manifest billing: Rechtsform und Aufbewahrung', () => {
  it('Standard: keine Rechtsform, keine Aufbewahrungsangabe', () => {
    const error: string[] = [];
    const b = checkAdminBilling({}, error);
    expect(error).toEqual([]);
    expect(b.issuer.legalForm).toBeNull();
    expect(b.retentionYears).toBeNull();
    expect(DEFAULT_RETENTION_YEARS).toBe(8);
  });

  it.each(['company', 'sole_proprietor', 'association'])(
    'akzeptiert legalForm %s',
    (legalForm) => {
      const error: string[] = [];
      const b = checkAdminBilling({ issuer: { name: 'X', legalForm } }, error);
      expect(error).toEqual([]);
      expect(b.issuer.legalForm).toBe(legalForm);
    },
  );

  it('lehnt eine unbekannte Rechtsform mit Pfad ab', () => {
    const error: string[] = [];
    checkAdminBilling({ issuer: { name: 'X', legalForm: 'gmbh' } }, error);
    expect(error.join('\n')).toContain('billing.issuer.legalForm');
  });

  it('liest retentionYears und prüft den Bereich', () => {
    const ok: string[] = [];
    expect(checkAdminBilling({ retentionYears: 10 }, ok).retentionYears).toBe(10);
    expect(ok).toEqual([]);

    for (const bad of [0, 2.5, 31]) {
      const error: string[] = [];
      checkAdminBilling({ retentionYears: bad }, error);
      expect(error.join('\n')).toContain('billing.retentionYears');
    }
  });
});

describe('Manifest billing einer App: Preise', () => {
  it('ohne Angaben: keine Stufen, Steuer und Fristen aus der Vorgabe der Preistafel', () => {
    const error: string[] = [];
    expect(checkAppBilling({}, error)).toEqual({
      tiers: [],
      taxRatePercent: null,
      paymentTermDays: null,
      averageDays: null,
    });
    expect(error).toEqual([]);
  });

  it('liest Stufen samt Steuer und Fristen', () => {
    const error: string[] = [];
    const b = checkAppBilling(
      { taxRatePercent: 7, paymentTermDays: 30, averageDays: 60, tiers: [{ key: 'basic', priceCents: 100, maxPersons: 5 }] },
      error,
    );
    expect(error).toEqual([]);
    expect(b.tiers).toEqual([
      expect.objectContaining({ key: 'basic', label: 'basic', priceCents: 100, maxPersons: 5 }),
    ]);
    expect(b).toMatchObject({ taxRatePercent: 7, paymentTermDays: 30, averageDays: 60 });
  });

  it('meldet doppelte Schlüssel und falsche Zahlen mit Pfad', () => {
    const error: string[] = [];
    checkAppBilling({ averageDays: 0, tiers: [{ key: 'a' }, { key: 'a', maxPersons: 0 }] }, error);
    const text = error.join('\n');
    expect(text).toContain('billing.averageDays');
    expect(text).toContain('billing.tiers[1].key');
    expect(text).toContain('billing.tiers[1].maxPersons');
  });
});
