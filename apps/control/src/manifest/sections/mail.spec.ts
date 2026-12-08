import { MAIL_PRESET, checkAppMail, checkMail } from './mail';

describe('Manifest-Abschnitt mail', () => {
  it('ist ohne Eintrag neutral', () => {
    const f: string[] = [];
    expect(checkMail(undefined, f)).toEqual(MAIL_PRESET);
    expect(f).toEqual([]);
    expect(MAIL_PRESET.legalLinks).toEqual([]);
    expect(MAIL_PRESET.domain).toBeNull();
  });

  it('weist einen Absendernamen mit <, >, Anführungszeichen, Zeilenumbruch oder über 80 Zeichen ab', () => {
    for (const bad of ['Foo <spy@evil.example>', 'Foo "x"', 'Foo\nBcc: x@evil.example', 'a'.repeat(81)]) {
      const f: string[] = [];
      expect(checkMail({ senderName: bad }, f).senderName).toBe(MAIL_PRESET.senderName);
      expect(f).toHaveLength(1);
    }
    const ok: string[] = [];
    expect(checkMail({ senderName: 'Alpha Team & Büro' }, ok).senderName).toBe('Alpha Team & Büro');
    expect(ok).toEqual([]);
  });

  it('liest Domäne, Antwortadresse, Webseite, Verweise und Anfrageziel', () => {
    const f: string[] = [];
    const m = checkMail(
      {
        domain: 'Example.COM',
        replyTo: 'hallo@example.com',
        websiteUrl: 'https://example.com',
        legalLinks: [{ text: 'Impressum', url: 'https://example.com/impressum' }],
        inquiryTo: 'kontakt@example.com',
      },
      f,
    );
    expect(f).toEqual([]);
    expect(m.domain).toBe('example.com');
    expect(m.replyTo).toBe('hallo@example.com');
    expect(m.legalLinks).toEqual([{ text: 'Impressum', url: 'https://example.com/impressum' }]);
    expect(m.inquiryTo).toBe('kontakt@example.com');
  });

  it('meldet ungültige Werte mit Pfad', () => {
    const f: string[] = [];
    checkMail(
      {
        domain: 'keine domain',
        replyTo: 'x',
        websiteUrl: 'http://unsicher.example',
        legalLinks: [{ text: 'A', url: 'ftp://x' }, 5],
        inquiryTo: 'y',
      },
      f,
    );
    const text = f.join('\n');
    for (const path of ['mail.domain', 'mail.replyTo', 'mail.websiteUrl', 'mail.legalLinks[0]', 'mail.legalLinks[1]', 'mail.inquiryTo']) {
      expect(text).toContain(path);
    }
  });
});

describe('Manifest-Abschnitt mail einer App (Markenwerte)', () => {
  it('ist ohne Eintrag ohne Markenwerte, der Absender heißt wie die App', () => {
    const f: string[] = [];
    expect(checkAppMail(undefined, 'Alpha', f)).toEqual({
      senderName: 'Alpha',
      accentColor: null,
      websiteUrl: null,
      legalLinks: [],
      footer: null,
      imprint: null,
    });
    expect(f).toEqual([]);
  });

  it('liest Akzentfarbe (klein geschrieben), Webseite, Rechtslinks und eigene Zeilen', () => {
    const f: string[] = [];
    const m = checkAppMail(
      {
        accentColor: '#2D5366',
        websiteUrl: 'https://alpha.example',
        legalLinks: [{ text: 'Impressum', url: 'https://alpha.example/impressum/' }],
        footer: 'Zeile 1',
        imprint: 'Anbieter Z',
      },
      'Alpha',
      f,
    );
    expect(f).toEqual([]);
    expect(m).toMatchObject({ accentColor: '#2d5366', websiteUrl: 'https://alpha.example', footer: 'Zeile 1', imprint: 'Anbieter Z' });
    expect(m.legalLinks).toHaveLength(1);
  });

  it('weist eine Akzentfarbe mit zu wenig Kontrast zu Weiß ab und nennt den Wert', () => {
    const f: string[] = [];
    expect(checkAppMail({ accentColor: '#7fbf7f' }, 'Alpha', f).accentColor).toBeNull();
    expect(f).toHaveLength(1);
    expect(f[0]).toContain('mail.accentColor');
    expect(f[0]).toContain('4,5:1');
  });

  it('weist ein falsches Farbformat, eine http-Webseite und kaputte Rechtslinks ab', () => {
    const f: string[] = [];
    checkAppMail({ accentColor: 'blau', websiteUrl: 'http://alpha.example', legalLinks: [{ text: 'X', url: 'javascript:1' }] }, 'Alpha', f);
    const text = f.join('\n');
    for (const path of ['mail.accentColor', 'mail.websiteUrl', 'mail.legalLinks[0]']) expect(text).toContain(path);
  });

  it('weist https-Adressen ab, die sich nicht als URL lesen lassen (würden sonst beim Versand werfen)', () => {
    const f: string[] = [];
    const m = checkAppMail({ websiteUrl: 'https://<script>', legalLinks: [{ text: 'X', url: 'https://' }] }, 'Alpha', f);
    expect(m.websiteUrl).toBeNull();
    expect(m.legalLinks).toEqual([]);
    expect(f.join('\n')).toContain('mail.websiteUrl');
    expect(f.join('\n')).toContain('mail.legalLinks[0]');
  });
});
