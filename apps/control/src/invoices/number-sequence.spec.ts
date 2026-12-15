import { formatNumber, splitNumber } from './number-sequence';

/**
 * Die reinen Bausteine des Nummernkreises.
 *
 * Die eigentliche Eigenschaft — keine Lücke, keine Doppelnummer unter
 * Nebenläufigkeit — lässt sich hier NICHT prüfen: JavaScript ist einfädig, ein
 * Rennen kann in einem Unit-Test gar nicht entstehen. Das steht in
 * `invoice-number.integration.spec.ts` und läuft gegen eine echte Datenbank.
 */
describe('formatNumber', () => {
  it('schreibt KÜRZEL-JJJJ-NNNN mit vier Stellen', () => {
    expect(formatNumber('TER', 2026, 1)).toBe('TER-2026-0001');
    expect(formatNumber('TER', 2026, 42)).toBe('TER-2026-0042');
    expect(formatNumber('HY', 2027, 9999)).toBe('HY-2027-9999');
  });

  /** Ab der 10.000. Rechnung wird die Nummer fünfstellig, statt überzulaufen; verglichen wird numerisch. */
  it('wächst über 9999 hinaus, statt überzulaufen', () => {
    expect(formatNumber('TER', 2026, 10_000)).toBe('TER-2026-10000');
    expect('TER-2026-10000' < 'TER-2026-9999').toBe(true);
    expect((splitNumber('TER-2026-10000')?.running ?? 0) > (splitNumber('TER-2026-9999')?.running ?? 0)).toBe(true);
  });
});

describe('splitNumber', () => {
  it('zerlegt eine gültige Nummer', () => {
    expect(splitNumber('TER-2026-0001')).toEqual({ prefix: 'TER', year: 2026, running: 1 });
    expect(splitNumber('A1B2C3-2027-1234')).toEqual({ prefix: 'A1B2C3', year: 2027, running: 1234 });
  });

  it('weist alles ab, was nicht dem Format entspricht', () => {
    for (const nonsense of [
      '2026-001',
      'TER-2026-001',
      'T-2026-0001',
      'TOOLONG-2026-0001',
      'ter-2026-0001',
      'TER-26-0001',
      'TER_2026_0001',
      'TER-2026-abcd',
      '',
      'Rechnung',
    ]) {
      expect(splitNumber(nonsense)).toBeNull();
    }
  });
});
