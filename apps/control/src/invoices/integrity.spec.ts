import { createHash } from 'node:crypto';
import {
  checkDocument,
  documentLine,
  findNumberGaps,
  isFailure,
} from './integrity';
import { sequenceLine } from './integrity.service';

const sha = (data: string) => createHash('sha256').update(data).digest('hex');

describe('checkDocument (Hash-Vergleich)', () => {
  const bytes = Buffer.from('%PDF-1.7 Beleg');

  it('ok, wenn Bytes und gespeicherte Pruefsumme zusammenpassen', () => {
    expect(checkDocument(bytes, sha('%PDF-1.7 Beleg'))).toMatchObject({ status: 'ok' });
  });

  it('akzeptiert eine in Grossbuchstaben gespeicherte Pruefsumme', () => {
    expect(checkDocument(bytes, sha('%PDF-1.7 Beleg').toUpperCase()).status).toBe('ok');
  });

  it('mismatch, wenn ein einziges Byte anders ist', () => {
    const result = checkDocument(Buffer.from('%PDF-1.7 Beleg!'), sha('%PDF-1.7 Beleg'));
    expect(result.status).toBe('mismatch');
    expect(result.expected).toBe(sha('%PDF-1.7 Beleg'));
    expect(result.actual).toBe(sha('%PDF-1.7 Beleg!'));
  });

  it('missing_content, wenn die Pruefsumme steht, die Bytes aber fehlen', () => {
    expect(checkDocument(null, sha('x')).status).toBe('missing_content');
  });

  it('missing_hash, wenn Bytes ohne Pruefsumme vorliegen', () => {
    expect(checkDocument(bytes, null).status).toBe('missing_hash');
  });

  it('absent (kein Befund), wenn das Dokument nie erzeugt wurde', () => {
    const result = checkDocument(null, null);
    expect(result.status).toBe('absent');
    expect(isFailure(result.status)).toBe(false);
  });

  it('nur ok und absent sind kein Befund', () => {
    expect(isFailure('ok')).toBe(false);
    expect(isFailure('absent')).toBe(false);
    for (const s of ['mismatch', 'missing_content', 'missing_hash'] as const) {
      expect(isFailure(s)).toBe(true);
    }
  });

  it('documentLine nennt erwartet/tatsaechlich nur bei Abweichung', () => {
    expect(documentLine('pdf', checkDocument(bytes, sha('%PDF-1.7 Beleg')))).toEqual({
      check: 'pdf_sha256',
      ok: true,
      status: 'ok',
    });
    const bad = documentLine('xml', checkDocument(bytes, sha('anders')));
    expect(bad).toMatchObject({ check: 'xml_sha256', ok: false, status: 'mismatch' });
    expect(bad.detail).toEqual({ expected: sha('anders'), actual: sha('%PDF-1.7 Beleg') });
  });
});

describe('findNumberGaps (Nummernkreis)', () => {
  it('meldet nichts bei lueckenlosem Kreis', () => {
    const result = findNumberGaps(['TER-2026-0001', 'TER-2026-0002', 'TER-2026-0003']);
    expect(result).toEqual({ gaps: [], unparseable: [], duplicates: [] });
  });

  it('findet fehlende Nummern je App und Jahr', () => {
    const result = findNumberGaps([
      'TER-2025-0001',
      'TER-2025-0002',
      'TER-2026-0001',
      'TER-2026-0004',
      'TER-2026-0005',
      // Eine andere App hat ihren eigenen Kreis: Dort ist alles in Ordnung.
      'HYS-2026-0001',
      'HYS-2026-0002',
    ]);
    expect(result.gaps).toEqual([
      { circle: 'TER-2026', year: 2026, missing: [2, 3], missingTotal: 2, highest: 5 },
    ]);
  });

  it('vergleicht numerisch: 10000 steht hinter 9999', () => {
    const numbers = Array.from({ length: 10_000 }, (_, i) =>
      `TER-2026-${String(i + 1).padStart(4, '0')}`,
    );
    expect(findNumberGaps(numbers).gaps).toEqual([]);
  });

  it('beschraenkt auf einen Kreis', () => {
    const result = findNumberGaps(['TER-2025-0002', 'HYS-2026-0002', 'TER-2026-0001'], { onlyCircle: 'TER-2026' });
    expect(result.gaps).toEqual([]);
  });

  it('meldet unlesbare und doppelte Nummern', () => {
    const result = findNumberGaps(['TER-2026-0001', 'ABC', 'TER-2026-0001']);
    expect(result.unparseable).toEqual(['ABC']);
    expect(result.duplicates).toEqual(['TER-2026-0001']);
  });

  it('kappt die Liste der fehlenden Nummern, zaehlt aber alle', () => {
    const result = findNumberGaps(['TER-2026-0100'], { maxListed: 5 });
    expect(result.gaps[0]).toMatchObject({ missingTotal: 99, highest: 100 });
    expect(result.gaps[0]?.missing).toEqual([1, 2, 3, 4, 5]);
  });

  it('sequenceLine: ok / gap', () => {
    expect(sequenceLine(findNumberGaps(['TER-2026-0001']))).toEqual({
      check: 'number_sequence',
      ok: true,
      status: 'ok',
    });
    const bad = sequenceLine(findNumberGaps(['TER-2026-0002']));
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe('gap');
    expect(bad.detail).toBeDefined();
  });
});
