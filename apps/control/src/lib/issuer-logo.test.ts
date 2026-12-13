import { describe, expect, it } from 'vitest';
import { LOGO_MAX_BYTES, pickForMode, validateIconSize, validateLogoFile } from './issuer-logo';

describe('validateLogoFile', () => {
  it('nimmt PNG und JPEG bis 512 KB an', () => {
    expect(validateLogoFile({ type: 'image/png', size: 1000 })).toBeNull();
    expect(validateLogoFile({ type: 'image/jpeg', size: LOGO_MAX_BYTES })).toBeNull();
  });
  it('lehnt andere Typen ab', () => {
    for (const type of ['image/svg+xml', 'image/gif', 'application/pdf', '']) {
      expect(validateLogoFile({ type, size: 1000 })).toBe('type');
    }
  });
  it('lehnt zu große und leere Dateien ab', () => {
    expect(validateLogoFile({ type: 'image/png', size: LOGO_MAX_BYTES + 1 })).toBe('size');
    expect(validateLogoFile({ type: 'image/png', size: 0 })).toBe('empty');
  });
});

describe('validateIconSize', () => {
  it('verlangt quadratisch (0,9–1,1) und mindestens 32 px', () => {
    expect(validateIconSize({ width: 256, height: 256 })).toBeNull();
    expect(validateIconSize({ width: 90, height: 100 })).toBeNull();
    expect(validateIconSize({ width: 110, height: 100 })).toBeNull();
    expect(validateIconSize({ width: 400, height: 100 })).toBe('not_square');
    expect(validateIconSize({ width: 89, height: 100 })).toBe('not_square');
    expect(validateIconSize({ width: 16, height: 16 })).toBe('too_small');
    expect(validateIconSize({ width: 32, height: 32 })).toBeNull();
    expect(validateIconSize({ width: 4096, height: 4096 })).toBeNull();
    expect(validateIconSize({ width: 4097, height: 4097 })).toBe('too_large');
    expect(validateIconSize(null)).toBe('unreadable');
  });
});

describe('pickForMode (Rückfall dunkel → hell)', () => {
  it('hell: immer das helle Bild', () => {
    expect(pickForMode('hell', 'dunkel', false)).toBe('hell');
  });
  it('dunkel: das dunkle Bild, fehlt es das helle', () => {
    expect(pickForMode('hell', 'dunkel', true)).toBe('dunkel');
    expect(pickForMode('hell', null, true)).toBe('hell');
  });
  it('ohne Bilder: null (Seitenleiste fällt auf Logo bzw. Buchstaben zurück)', () => {
    expect(pickForMode(null, null, true)).toBeNull();
    expect(pickForMode(null, null, false)).toBeNull();
  });
});
