import { signatureHeader, verifySignature, parseSignature, SIGNATURE_TOLERANCE_MS } from './organisation-signature';

const KEY = 'ein-geheimer-schluessel-mit-genug-laenge';
const NOW = Date.UTC(2026, 11, 15, 10, 0, 0);

describe('Signatur der Änderungsmeldung', () => {
  it('nimmt eine gültige Signatur an und nennt die Nonce', () => {
    const header = signatureHeader(KEY, 'instanz-1', NOW, 'nonce-12345678');
    expect(verifySignature(KEY, 'instanz-1', header, NOW + 1000)).toEqual({ kind: 'ok', nonce: 'nonce-12345678' });
  });

  it('lehnt falschen Schlüssel, andere Instanz, veränderte Nonce und Kauderwelsch ab', () => {
    const header = signatureHeader(KEY, 'instanz-1', NOW, 'nonce-12345678');
    expect(verifySignature('anderer-schluessel-anderer-schluessel', 'instanz-1', header, NOW).kind).toBe('invalid');
    expect(verifySignature(KEY, 'instanz-2', header, NOW).kind).toBe('invalid');
    expect(verifySignature(KEY, 'instanz-1', header.replace('nonce-12345678', 'nonce-87654321'), NOW).kind).toBe('invalid');
    expect(verifySignature(KEY, 'instanz-1', 'irgendwas', NOW).kind).toBe('invalid');
    expect(verifySignature(KEY, 'instanz-1', undefined, NOW).kind).toBe('invalid');
    expect(parseSignature('t=1,n=zu-kurz,v1=00')).toBeNull();
  });

  it('lehnt einen Zeitstempel außerhalb der Toleranz ab, in beide Richtungen', () => {
    const header = signatureHeader(KEY, 'instanz-1', NOW, 'nonce-12345678');
    expect(verifySignature(KEY, 'instanz-1', header, NOW + SIGNATURE_TOLERANCE_MS + 2000).kind).toBe('expired');
    expect(verifySignature(KEY, 'instanz-1', header, NOW - SIGNATURE_TOLERANCE_MS - 2000).kind).toBe('expired');
  });
});
