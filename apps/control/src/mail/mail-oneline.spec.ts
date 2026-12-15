import { oneLine } from './mail.service';

describe('Namen in Mails', () => {
  it('stehen einzeilig: Zeilenumbrüche und Steuerzeichen werden zu einem Leerzeichen', () => {
    expect(oneLine('Verein\r\nBetrug: klicke hier\u0007 jetzt')).toBe('Verein Betrug: klicke hier jetzt');
  });

  it('werden auf 80 Zeichen gekürzt', () => {
    const line = oneLine('x'.repeat(500));
    expect(line).toHaveLength(80);
    expect(line.endsWith('…')).toBe(true);
  });

  it('lassen kurze Namen unverändert', () => {
    expect(oneLine('  Solawi Beispiel eG ')).toBe('Solawi Beispiel eG');
  });
});
