import {
  PRICE_PRESETS,
  PricingConfigService,
  issues,
} from './pricing.config';
import { averageActivePersons, tierFor } from './pricing.tier';
import { PriceConfigurationInvalidError, PriceListMissingError } from './invoice.errors';
import type { PriceTable } from './pricing.types';

function configWith(): PricingConfigService {
  return new PricingConfigService();
}

function tableWith(change: Partial<PriceTable>): PriceTable {
  return { ...PRICE_PRESETS, ...change };
}

describe('Preistafel — die neutralen Vorgaben', () => {
  it('führt Stufen bis 10, bis 30 und nach oben offen', () => {
    expect(PRICE_PRESETS.tiers.map((s) => s.maxPersons)).toEqual([10, 30, null]);
  });

  it('nennt monatlich 10, 20 und 30 € netto', () => {
    expect(PRICE_PRESETS.tiers.map((s) => s.monthlyCent)).toEqual([
      1_000, 2_000, 3_000,
    ]);
  });

  it('nennt halbjährlich 59, 119 und 179 € netto', () => {
    expect(PRICE_PRESETS.tiers.map((s) => s.halfYearlyCent)).toEqual([
      5_900, 11_900, 17_900,
    ]);
  });

  it('nennt die Einrichtung mit 50 € netto — in jeder Stufe dieselbe', () => {
    // Die Zahlen der Vorgaben sind Platzhalter. Dass Webseite/Manifest und
    // Preistafel dieselben Preise nennen, prüft `pricing-manifest.spec.ts`.
    expect(PRICE_PRESETS.tiers.map((s) => s.setupCent)).toEqual([
      5_000, 5_000, 5_000,
    ]);
  });

  /**
   * DER JAHRESPREIS IST DEFINIERT ALS ELF MONATSRATEN.
   *
   * Der Test steht hier nicht wegen der Schönheit der Zahl, sondern damit eine
   * spätere Preisänderung nicht versehentlich nur eine der beiden anfasst. Wer
   * den Monatspreis anhebt und den Jahrespreis vergisst, verschenkt still den
   * Unterschied — auf jeder Jahresrechnung, jahrelang.
   */
  it('rechnet den Jahrespreis als elf Monatsraten', () => {
    for (const tier of PRICE_PRESETS.tiers) {
      expect(tier.yearlyCent).toBe(tier.monthlyCent * 11);
    }
  });

  it('bildet den Durchschnitt über 90 Tage', () => {
    expect(PRICE_PRESETS.averageDays).toBe(90);
  });
});

describe('beanstandungen', () => {
  it('lässt die Vorgaben durch', () => {
    expect(issues(PRICE_PRESETS)).toEqual([]);
  });

  it('verlangt genau eine nach oben offene Stufe', () => {
    const two = tableWith({
      tiers: PRICE_PRESETS.tiers.map((s) => ({ ...s, maxPersons: null })),
    });
    expect(issues(two).join(' ')).toContain('nach oben offen');
  });

  it('verlangt, dass die offene Stufe die letzte ist', () => {
    const swapped = tableWith({
      tiers: [...PRICE_PRESETS.tiers].reverse(),
    });
    expect(issues(swapped).join(' ')).toContain('muss die letzte sein');
  });

  it('verlangt streng steigende Schwellen', () => {
    const [first, second, third] = PRICE_PRESETS.tiers;
    const same = tableWith({
      tiers: [
        { ...(first as (typeof PRICE_PRESETS.tiers)[number]), maxPersons: 30 },
        second as (typeof PRICE_PRESETS.tiers)[number],
        third as (typeof PRICE_PRESETS.tiers)[number],
      ],
    });
    expect(issues(same).join(' ')).toContain('streng steigen');
  });

  it('weist Beträge ab, die keine ganzen Cent sind', () => {
    const [first, ...rest] = PRICE_PRESETS.tiers;
    const malformed = tableWith({
      tiers: [
        {
          ...(first as (typeof PRICE_PRESETS.tiers)[number]),
          monthlyCent: 19.99,
        },
        ...rest,
      ],
    });
    expect(issues(malformed).join(' ')).toContain('ganze Zahl in Cent');
  });

  it('weist doppelte Schlüssel ab', () => {
    const [first, second, third] = PRICE_PRESETS.tiers;
    const twice = tableWith({
      tiers: [
        first as (typeof PRICE_PRESETS.tiers)[number],
        {
          ...(second as (typeof PRICE_PRESETS.tiers)[number]),
          key: 'stufe1',
        },
        third as (typeof PRICE_PRESETS.tiers)[number],
      ],
    });
    expect(issues(twice).join(' ')).toContain('doppelt');
  });
});

describe('PricingConfigService', () => {
  it('nimmt ohne Manifest die Vorgaben', () => {
    expect(configWith().read()).toBe(PRICE_PRESETS);
  });

  it('findet eine Stufe über ihren Schlüssel', () => {
    expect(configWith().tier('stufe2')?.monthlyCent).toBe(2_000);
    expect(configWith().tier('gibtsnicht')).toBeNull();
    expect(configWith().tier(null)).toBeNull();
  });

  it('bricht den Start ab, wenn CONTROL_PRICE_TABLE gesetzt ist, ohne den Wert zu nennen', () => {
    process.env['CONTROL_PRICE_TABLE'] = 'geheimer-wert';
    try {
      expect(() => configWith().onModuleInit()).toThrow(/CONTROL_PRICE_TABLE wird seit 2\.0 nicht mehr unterstützt/);
      expect(() => configWith().onModuleInit()).not.toThrow(/geheimer-wert/);
    } finally {
      delete process.env['CONTROL_PRICE_TABLE'];
    }
  });
});

describe('tierFor — die Schwellen', () => {
  const tiers = PRICE_PRESETS.tiers;

  it.each([
    [1, 'stufe1'],
    [10, 'stufe1'],
    [11, 'stufe2'],
    [30, 'stufe2'],
    [31, 'stufe3'],
    [500, 'stufe3'],
  ])('ordnet %i aktive Personen der %s zu', (persons, expected) => {
    expect(tierFor(persons, tiers)?.key).toBe(expected);
  });

  /**
   * DER DURCHSCHNITT WIRD VOR DEM VERGLEICH GERUNDET.
   *
   * Ohne das fiele ein Durchschnitt von 10,4 in Stufe 2, obwohl an keinem
   * einzigen Tag mehr als zehn Personen aktiv waren.
   */
  it('rundet den Durchschnitt kaufmännisch, bevor es vergleicht', () => {
    expect(tierFor(10.4, tiers)?.key).toBe('stufe1');
    expect(tierFor(10.5, tiers)?.key).toBe('stufe2');
    expect(tierFor(30.49, tiers)?.key).toBe('stufe2');
    expect(tierFor(30.5, tiers)?.key).toBe('stufe3');
  });
});

describe('averageActivePersons', () => {
  it('mittelt über die gelieferten Werte', () => {
    expect(averageActivePersons([10, 20, 30])).toEqual({
      average: 20,
      measurementDays: 3,
    });
  });

  /**
   * FEHLGESCHLAGENE ABFRAGEN ZÄHLEN NICHT ALS NULL.
   *
   * `Kennzahl.aktivePersonen` ist seit Etappe 3 nullbar, weil eine
   * fehlgeschlagene Abfrage keine Zahlen hat. Zöge man sie als 0 in den
   * Durchschnitt, wäre eine Woche Netzstörung beim Kunden ein Rabatt.
   */
  it('übergeht Tage ohne Messung, statt sie als 0 zu zählen', () => {
    expect(averageActivePersons([30, null, null, 30])).toEqual({
      average: 30,
      measurementDays: 2,
    });
    // Zum Vergleich: Als Nullen gezählt ergäbe dasselbe 15 — und damit eine
    // Stufe zu niedrig.
    expect(tierFor(30, PRICE_PRESETS.tiers)?.key).toBe('stufe2');
    expect(tierFor(15, PRICE_PRESETS.tiers)?.key).toBe('stufe2');
  });

  it('liefert null, wenn es keine einzige Messung gab', () => {
    expect(averageActivePersons([null, null])).toEqual({
      average: null,
      measurementDays: 0,
    });
    expect(averageActivePersons([])).toEqual({
      average: null,
      measurementDays: 0,
    });
  });
});

describe('PricingConfigService mit Datenbank (Vorrang, ohne echte DB)', () => {
  it('liest nach reload() die DB-Tafel und lässt Umgebung/Manifest dahinter zurücktreten', async () => {
    const rows = [
      { key: 'x', label: 'X', maxPersons: 5, monthlyCent: 100, halfYearlyCent: 550, yearlyCent: 1100, setupCent: 0, sortOrder: 0, archivedAt: null },
      { key: 'y', label: 'Y', maxPersons: null, monthlyCent: 200, halfYearlyCent: 1100, yearlyCent: 2200, setupCent: 0, sortOrder: 1, archivedAt: null },
      { key: 'alt', label: 'Alt', maxPersons: 3, monthlyCent: 50, halfYearlyCent: 250, yearlyCent: 500, setupCent: 0, sortOrder: 2, archivedAt: new Date() },
    ];
    const prisma = {
      priceList: {
        findUnique: async () => ({
          appId: 'app-1',
          taxRatePercent: 7,
          paymentTermDays: 30,
          averageDays: 45,
          currency: 'EUR',
          updatedAt: new Date('2026-11-01T00:00:00Z'),
        }),
      },
      priceTier: { findMany: async () => rows },
    };
    const service = new PricingConfigService(undefined, prisma as never);
    await service.reload('app-1');

    const table = service.read('app-1');
    expect(table.tiers.map((s) => s.key)).toEqual(['x', 'y']);
    expect(table.taxRate).toBe(7);
    expect(table.paymentDueDays).toBe(30);
    expect(table.averageDays).toBe(45);
    expect(service.isActive('alt', 'app-1')).toBe(false);
    expect(service.tier('alt', 'app-1')?.label).toBe('Alt');
  });

  it('weigert sich, eine unstimmige DB-Tafel zu übernehmen', async () => {
    const prisma = {
      priceList: {
        findUnique: async () => ({
          appId: 'app-1', taxRatePercent: 19, paymentTermDays: 14, averageDays: 90,
          currency: 'EUR', updatedAt: new Date(),
        }),
      },
      priceTier: {
        findMany: async () => [
          { key: 'x', label: 'X', maxPersons: 5, monthlyCent: 1, halfYearlyCent: 1, yearlyCent: 1, setupCent: 0, sortOrder: 0, archivedAt: null },
        ],
      },
    };
    const service = new PricingConfigService(undefined, prisma as never);
    await expect(service.reload('app-1')).rejects.toBeInstanceOf(PriceConfigurationInvalidError);
  });
});

describe('PricingConfigService mit Datenbank: kein stiller Rückfall auf Vorgaben', () => {
  const prisma = { priceList: {}, priceTier: {} } as never;

  it('wirft bei einer unbekannten oder inaktiven App-Id', () => {
    const service = new PricingConfigService(undefined, prisma);
    expect(() => service.read('unbekannt')).toThrow(PriceListMissingError);
    expect(() => service.tier('stufe1', 'unbekannt')).toThrow(PriceListMissingError);
    expect(() => service.isActive('stufe1', 'unbekannt')).toThrow(PriceListMissingError);
  });

  it('wirft ohne aktive App, statt mit Vorgabepreisen zu rechnen', () => {
    const service = new PricingConfigService(undefined, prisma);
    expect(() => service.read()).toThrow(PriceListMissingError);
    expect(() => service.read()).toThrow(/keine aktive App/);
  });
});
