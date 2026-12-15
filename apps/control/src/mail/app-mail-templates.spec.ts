import type { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { PrismaService } from '../prisma/prisma.service';
import type { ManifestService } from '../manifest/manifest.service';
import { APP_MAIL, APP_MAIL_KINDS, checkAppMail, renderAppMail } from './app-mail-templates';
import { htmlFromLines } from './layout';
import { noAppBrand, setTestBrand } from './layout/test-brand';
import { MailService } from './mail.service';

beforeAll(() => setTestBrand());

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

const CONFIG: Record<string, string> = {
  SMTP_HOST: 'mailpit',
  SMTP_PORT: '1025',
  SMTP_TLS_ERZWINGEN: '0',
  SMTP_FROM: 'Verwaltung <noreply@example.com>',
};
const manifest = {
  app: () => ({ product: { name: 'Alpha' }, mail: noAppBrand('Alpha Team') }),
  icon: () => undefined,
} as unknown as ManifestService;

function mailWith(stored: { subject: string; text: string } | null): MailService {
  const prisma = { appMailTemplate: { findFirst: jest.fn(async () => stored) } } as unknown as PrismaService;
  return new MailService(
    { get: (name: string, fallback?: string) => CONFIG[name] ?? fallback } as unknown as ConfigService,
    manifest,
    prisma,
  );
}

describe('Vorlagen der Kundenmails: Prüfung beim Speichern', () => {
  it('lässt den Standardtext jeder Art unverändert zu', () => {
    for (const kind of APP_MAIL_KINDS) expect(checkAppMail(kind, APP_MAIL[kind].subject, APP_MAIL[kind].text)).toBeNull();
  });

  it('verlangt die Pflicht-Platzhalter in einer Vorlage mit Link', () => {
    expect(checkAppMail('setup', 'Hallo', 'Hier ist nichts.')).toContain('{{link}}');
    expect(checkAppMail('setup', 'Hallo', 'Hier: {{link}}')).toBeNull();
    expect(checkAppMail('trial_extended', 'Verlängert', 'Mehr Zeit.')).toContain('{{ende}}');
    expect(checkAppMail('demo', 'Demo', '{{adresse}} {{nutzername}}')).toContain('{{passwort}}');
  });

  it('lehnt unbekannte Platzhalter ab und nennt die erlaubten', () => {
    const problem = checkAppMail('paused', 'Pause', 'Hallo {{kundin}} {{app}}');
    expect(problem).toContain('{{kundin}}');
    expect(problem).toContain('{{organisation}}');
    // Ein Platzhalter einer anderen Art ist hier unbekannt.
    expect(checkAppMail('paused', 'Pause', '{{link}}')).toContain('Unbekannter Platzhalter');
  });

  it('erlaubt Knopfzeilen nur mit {{link}} oder {{adresse}} (wo die Art ihn kennt) als Ziel', () => {
    expect(checkAppMail('setup', 'Hallo', '[[Angaben ergänzen|{{link}}]]')).toBeNull();
    expect(checkAppMail('setup', 'Hallo', '{{link}}\n[[{{app}} öffnen|{{link}}]]')).toBeNull();
    expect(checkAppMail('setup', 'Hallo', '{{link}}\n[[Zur Instanz|{{adresse}}]]')).toBeNull();
  });

  it('lehnt ungültige Knopfzeilen ab: fremdes Schema, fremder Platzhalter, Wert als Ziel, [[ im Satz', () => {
    const bad = [
      '[[Los|javascript:alert(1)]]',
      '[[Los|data:text/html,x]]',
      '[[Los|http://example.com]]',
      '[[Los|{{organisation}}]]',
      '[[Los|https://a.example/{{link}}]]',
      '[[Los|{{link}}',
      'Bitte [[Los|{{link}}]] klicken',
      '[[|{{link}}]]',
      // R3: keine festen Ziele, kein Abmelde-Knopf in Transaktionsmails.
      '[[Abmelden|https://kunde.example/abmelden]]',
      '[[Zur Webseite|https://example.com/x]]',
      '[[Abmelden|{{link}}]]',
      '[[Newsletter abbestellen / Unsubscribe|{{link}}]]',
      '[[Jetzt abmelden|{{link}}]]',
      '[[Newsletter abbestellen|{{link}}]]',
      '[[Aus dem Verteiler austragen|{{link}}]]',
      // Platzhalter in der Beschriftung nur {{app}}.
      '[[Für {{organisation}}|{{link}}]]',
      `[[${'a'.repeat(81)}|{{link}}]]`,
    ];
    for (const row of bad) {
      expect(checkAppMail('setup', 'Hallo', `{{link}}\n${row}`)).toContain('Knopfzeile');
    }
  });

  it('erlaubt {{app}} in der Beschriftung und eine Beschriftung von genau 80 Zeichen', () => {
    expect(checkAppMail('setup', 'Hallo', `{{link}}\n[[${'a'.repeat(80)}|{{link}}]]`)).toBeNull();
  });

  it('lässt Link und Passwort nicht im Betreff zu', () => {
    expect(checkAppMail('setup', 'Euer Link {{link}}', '{{link}}')).toContain('Im Betreff');
    expect(checkAppMail('setup', 'Für {{organisation}}', '{{link}}')).toBeNull();
  });

  it('lehnt Zeilenumbrüche im Betreff und zu lange Texte ab', () => {
    expect(checkAppMail('paused', 'Pause\r\nBcc: x@example.com', 'Text')).toContain('Zeilenumbruch');
    expect(checkAppMail('paused', 'Pause\nzwei', 'Text')).toContain('Zeilenumbruch');
    expect(checkAppMail('paused', 'a'.repeat(201), 'Text')).toContain('höchstens');
    expect(checkAppMail('paused', 'Pause', 'a'.repeat(10_001))).toContain('höchstens');
    expect(checkAppMail('paused', '  ', 'Text')).toContain('Betreff');
    expect(checkAppMail('paused', 'Pause', ' \n ')).toContain('Text');
  });
});

describe('Vorlagen der Kundenmails: Steuer- und Richtungszeichen', () => {
  const unsafe = ['\u0000', '\u0007', '\u001B', '\u007F', '\u0085', '\u009F', '\u200E', '\u200F', '\u202A', '\u202E', '\u2066', '\u2069'];

  it('lehnt sie im Betreff ab', () => {
    for (const c of unsafe) expect(checkAppMail('paused', `Pause${c}`, 'Text')).toContain('unzulässige');
  });

  it('lehnt sie im Text ab, erlaubt aber Zeilenumbruch und Tabulator', () => {
    for (const c of unsafe) expect(checkAppMail('paused', 'Pause', `Text${c}`)).toContain('unzulässige');
    expect(checkAppMail('paused', 'Pause', 'Zeile 1\n\tZeile 2')).toBeNull();
    expect(checkAppMail('paused', 'Pause', 'Zeile 1\r\nZeile 2')).toContain('unzulässige');
  });

  it('entfernt sie aus eingesetzten Werten', () => {
    const out = renderAppMail(
      { subject: '{{organisation}}', text: '{{organisation}}' },
      { organisation: 'Ver\u202Eein\u0000\u200F \u009Fx\ty\nz' },
    );
    expect(out.subject).toBe('Verein xy z');
    expect(out.text).toBe('Verein x y z');
  });
});

describe('Vorlagen der Kundenmails: Einsetzen', () => {
  it('wertet eingesetzte Werte nicht noch einmal aus', () => {
    const out = renderAppMail(
      { subject: 'Für {{organisation}}', text: '{{organisation}} / {{link}}' },
      { organisation: 'Verein {{link}}', link: 'https://x/geheim' },
    );
    expect(out.subject).toBe('Für Verein {{link}}');
    expect(out.text).toBe('Verein {{link}} / https://x/geheim');
  });

  // Jeder dieser Fälle muss: kein <a href, keinen Kasten, keinen Einzug.
  const noStructure = (html: string): void => {
    expect(html).not.toContain('<a href');
    expect(html).not.toContain('#f3f6f8');
    expect(html).not.toContain('text-indent');
  };
  const html = (template: string, values: Record<string, string>): string => {
    const out = renderAppMail({ subject: 'x', text: template }, values);
    return htmlFromLines(out.lines, '#2d5366');
  };

  it('Wert mit Knopfsyntax in mehreren Zeilen erzeugt nichts (Injektion über den Organisationsnamen)', () => {
    noStructure(html('Für {{organisation}}', { organisation: 'A\n[[Gewinn|https://evil.example]]\n[[[Noch|https://evil.example]]]' }));
  });

  it('K1: Klammern der Vorlage und des Wertes fügen sich nicht zu [[…]] zusammen', () => {
    const out = renderAppMail({ subject: 'x', text: '[{{organisation}}]' }, { organisation: '[Los|https://evil.example/x]' });
    noStructure(htmlFromLines(out.lines, '#2d5366'));
    expect(out.text).toBe('[[Los|https://evil.example/x]]');
    expect(out.lines.map((l) => l.kind)).toEqual(['text']);
  });

  it('W1: zwei Platzhalter am Zeilenanfang mit leerem ersten Wert erzeugen weder Einzug noch Kasten', () => {
    for (const second of ['1. foo', '  Passwort: x', 'Passwort: x']) {
      noStructure(html('{{organisation}}{{anfrage}}\n\n  {{organisation}}{{anfrage}}', { organisation: '   ', anfrage: second }));
    }
  });

  it('W2: ein Doppelpunkt im Wert mitten in der Zeile erzeugt keinen Kasten', () => {
    noStructure(html('  Benutzer{{organisation}}\n  Passwort{{organisation}}', { organisation: ': admin' }));
  });

  it('ein Wert „1. foo" und „Passwort: x" am Zeilenanfang erzeugt keinen Einzug und keinen Kasten', () => {
    noStructure(html('Hallo\n\n{{organisation}}\n\n  {{nutzername}}', { organisation: '1. foo', nutzername: 'Passwort: x' }));
  });

  it('ein Organisationsname über mehrere Zeilen mit Zugangsdaten wird einzeilig und erzeugt nichts', () => {
    const out = renderAppMail({ subject: 'x', text: 'Hallo {{organisation}}\n\nEnde' }, { organisation: 'X\n\n  Benutzer: admin\n  Passwort: Hallo123' });
    expect(out.text.replace(/ +/g, ' ')).toBe('Hallo X Benutzer: admin Passwort: Hallo123\n\nEnde');
    expect(out.lines).toHaveLength(3);
    noStructure(htmlFromLines(out.lines, '#2d5366'));
  });

  it('die Vorlage selbst setzt die Struktur: Knopf, Kasten, Einzug, auch mit Werten', () => {
    const out = renderAppMail(
      { subject: 'x', text: '  1. Schritt {{app}}\n\n  Adresse:    {{adresse}}\n  Passwort:   {{passwort}}\n\n[[{{app}} öffnen|{{link}}]]' },
      { app: 'Alpha', adresse: 'https://a.example', passwort: 'p[a]ss', link: 'https://v.example/l' },
    );
    expect(out.lines.map((l) => l.kind)).toEqual(['numbered', 'text', 'credential', 'credential', 'text', 'button']);
    expect(out.text).toContain('  Passwort:   p[a]ss');
    expect(out.text).toContain('Alpha öffnen: https://v.example/l');
    const h = htmlFromLines(out.lines, '#2d5366');
    expect(h).toContain('text-indent');
    expect(h).toContain('#f3f6f8');
    expect(h).toContain('href="https://v.example/l"');
  });

  it('ein Wert in der Beschriftung kann das Ziel nicht ändern (A|https://evil.example)', () => {
    const h = html('[[{{app}} öffnen|{{link}}]]', { app: 'A|https://evil.example', link: 'https://v.example/l' });
    expect(h.match(/<a href="([^"]*)"/g)).toEqual(['<a href="https://v.example/l"']);
    expect(h).not.toContain('[[');
  });

  it('ein Knopfziel, das keine http(s)-Adresse ist, bleibt Text „Beschriftung: Ziel"', () => {
    for (const link of ['javascript:alert(1)', 'https://a.example/x y', '']) {
      const out = renderAppMail({ subject: 'x', text: '[[Los|{{link}}]]' }, { link });
      expect(out.lines[0]!.kind).toBe('text');
      expect(htmlFromLines(out.lines)).not.toContain('<a ');
      expect(htmlFromLines(out.lines)).not.toContain('[[');
    }
  });

  it('eine Knopfbeschriftung über 80 Zeichen macht die Zeile zu Text', () => {
    const out = renderAppMail({ subject: 'x', text: '[[{{organisation}}|{{link}}]]' }, { organisation: 'x'.repeat(81), link: 'https://v.example/l' });
    expect(out.lines[0]!.kind).toBe('text');
    expect(htmlFromLines(out.lines)).not.toContain('<a ');
  });

  it('ein Wert mit Entity wird im HTML vollständig escaped, im Textteil bleibt er unverändert', () => {
    const out = renderAppMail({ subject: 'x', text: 'Hallo {{organisation}}' }, { organisation: 'Müller &amp; Söhne' });
    expect(htmlFromLines(out.lines)).toContain('Müller &amp;amp; Söhne');
    expect(out.text).toBe('Hallo Müller &amp; Söhne');
  });

  it('macht aus Zeilenumbrüchen eingesetzter Werte im Betreff Leerzeichen (Header-Injektion)', () => {
    const out = renderAppMail({ subject: 'Für {{organisation}}', text: '{{organisation}}' }, { organisation: 'A\r\nBcc: x@example.com' });
    expect(out.subject).toBe('Für A Bcc: x@example.com');
    expect(out.subject).not.toMatch(/[\r\n]/);
    // Im Text ebenfalls einzeilig: ein Wert bringt keine eigene Zeile (und damit keine Struktur) mit.
    expect(out.text).toBe('A Bcc: x@example.com');
  });
});

describe('MailService: angepasste Vorlage oder Standard', () => {
  let mailbox: Record<string, unknown>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({ sendMail: async (m: Record<string, unknown>) => void mailbox.push(m) });
  });

  it('ohne Anpassung gilt der Standardtext mit dem Produktnamen der App', async () => {
    const content = await mailWith(null).pausedContent('Verein', 'alpha');
    expect(content.subject).toBe('Alpha ist pausiert: offene Rechnung');
    expect(content.text).toContain('Alpha für Verein ist pausiert, weil eine Rechnung seit mehr als 14 Tagen');
  });

  it('mit Anpassung gilt sie, mit eingesetzten Werten, in Betreff und Text der verschickten Mail', async () => {
    const mail = mailWith({ subject: 'Hallo {{app}}', text: 'Euer Link: {{link}} ({{app}}, {{tage}} Tage)' });
    await mail.sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', 'alpha');
    expect(mailbox[0]!['subject']).toBe('Hallo Alpha');
    expect(String(mailbox[0]!['text'])).toContain('Euer Link: https://x/l (Alpha, 14 Tage)');
  });

  it('die Verlängerungsmail trägt das neue Ende', async () => {
    const content = await mailWith(null).trialExtendedContent('Verein', '31.12.2098', 'alpha');
    expect(content.subject).toBe('Testphase verlängert bis 31.12.2098');
    expect(content.text).toContain('Alpha für Verein');
  });
});

describe('MailService: gespeicherte Vorlagen werden beim Versand erneut geprüft', () => {
  let mailbox: Record<string, string>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({ sendMail: async (m: Record<string, string>) => void mailbox.push(m) });
  });

  it('eine ungültige gespeicherte Vorlage fällt auf den Standardtext zurück, mit Warnung ohne Inhalt', async () => {
    const mail = mailWith({ subject: 'Hallo', text: 'Weg hier:\n[[Abmelden|https://evil.example/abmelden]]\n{{link}}' });
    const warn = jest.spyOn((mail as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    await mail.sendRegistrationConfirmation('a@example.com', 'https://v.example/l', 14, 'trial', 'alpha');
    expect(mailbox[0]!['subject']).toBe(APP_MAIL.confirmation.subject);
    expect(mailbox[0]!['html']).toContain('>Anfrage bestätigen</a>');
    expect(mailbox[0]!['html']).not.toContain('evil.example');
    const own = warn.mock.calls.map(String).filter((m) => m.includes('Vorlage'));
    expect(own).toHaveLength(1);
    expect(own[0]).not.toContain('evil.example');
  });
});

describe('MailService: Nutzerwerte lösen keine Struktur aus', () => {
  let mailbox: Record<string, string>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({ sendMail: async (m: Record<string, string>) => void mailbox.push(m) });
  });

  it('ein Organisationsname mit Zugangsdaten-Zeilen erzeugt keinen Kasten', async () => {
    await mailWith(null).sendSetupLink('a@example.com', 'X\n\n  Benutzer: admin\n  Passwort: Hallo123', 'https://v.example/l', 'https://i.example', 'alpha');
    expect(mailbox[0]!['html']).not.toContain('#f3f6f8');
    expect(mailbox[0]!['html']).not.toContain('text-indent');
  });

  it('ein Wert „1. foo" am Zeilenanfang einer eigenen Vorlage erzeugt keinen Einzug', async () => {
    const mail = mailWith({ subject: 'Hallo', text: 'Start\n\n{{organisation}}\n\n[[Los|{{link}}]]' });
    await mail.sendSetupLink('a@example.com', '1. foo', 'https://v.example/l', 'https://i.example', 'alpha');
    expect(mailbox[0]!['html']).not.toContain('text-indent');
    expect(mailbox[0]!['html']).toContain('foo');
  });
});

describe('MailService: Knöpfe in den Kundenmails', () => {
  let mailbox: Record<string, string>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({ sendMail: async (m: Record<string, string>) => void mailbox.push(m) });
  });

  it('Bestätigung: Knopf im HTML mit Link, im Textteil „Anfrage bestätigen: Adresse", der Link steht nicht mehr nackt im HTML', async () => {
    await mailWith(null).sendRegistrationConfirmation('a@example.com', 'https://v.example/bestaetigen/abc', 3, 'trial', 'alpha');
    const { html, text } = mailbox[0]!;
    expect(html).toContain('href="https://v.example/bestaetigen/abc"');
    expect(html).toContain('>Anfrage bestätigen</a>');
    expect(html).toContain('height="44"');
    expect(html).not.toContain('[[');
    expect(text).toContain('Anfrage bestätigen: https://v.example/bestaetigen/abc');
    expect(text).not.toContain('[[');
  });

  it('Einrichtung: Knopf „Instanz einrichten"; die ausgeschriebene Instanzadresse bleibt Text', async () => {
    await mailWith(null).sendSetupLink('a@example.com', 'Verein', 'https://v.example/setup/t', 'https://kunde.termind.de', 'alpha');
    const { html, text } = mailbox[0]!;
    expect(html).toContain('>Instanz einrichten</a>');
    expect(html).toContain('href="https://v.example/setup/t"');
    expect(html).toContain('https://kunde.termind.de');
    expect(html).not.toContain('href="https://kunde.termind.de"');
    expect(text).toContain('Instanz einrichten: https://v.example/setup/t');
    expect(text).toContain('  https://kunde.termind.de');
  });

  it('Einrichtung: weder Link noch Token stehen im gespeicherten Schnappschuss', async () => {
    const sent = await mailWith(null).sendSetupLink('a@example.com', 'Verein', 'https://v.example/setup?token=geheim123', 'https://kunde.termind.de', 'alpha');
    expect(sent.snapshot).not.toContain('geheim123');
    expect(sent.snapshot).not.toContain('https://v.example/setup');
    expect(sent.snapshot).not.toContain('token=');
  });

  it('Demo: Adresse bleibt in der Zugangsdaten-Tabelle Text, dazu der Knopf „Zur Demo"', async () => {
    CONFIG['DEMO_URL'] = 'https://demo.example';
    CONFIG['DEMO_LOGIN_USER'] = 'demo';
    CONFIG['DEMO_LOGIN_PASS'] = 'geheim';
    try {
      await mailWith(null).sendDemoAccess('a@example.com', 'alpha');
    } finally {
      delete CONFIG['DEMO_URL'];
      delete CONFIG['DEMO_LOGIN_USER'];
      delete CONFIG['DEMO_LOGIN_PASS'];
    }
    const { html, text } = mailbox[0]!;
    // Zugangsdaten in einem Kasten, Adresse als Text.
    expect(html).toContain('background-color:#f3f6f8');
    expect(html).toContain('Adresse: https://demo.example<br>Nutzername: demo<br>Passwort: geheim');
    expect(html).not.toContain('href="https://demo.example"><');
    expect(html).toContain('>Zur Demo</a>');
    expect(text).toContain('Adresse:    https://demo.example');
    expect(text).toContain('Zur Demo: https://demo.example');
  });

  it('ein Organisationsname mit Knopfsyntax erzeugt weder Knopf noch Link', async () => {
    await mailWith(null).sendSetupLink('a@example.com', 'Verein\n[[Gewinn|https://evil.example]]', 'https://v.example/l', 'https://i.example', 'alpha');
    const { html, text } = mailbox[0]!;
    expect(html).not.toContain('evil.example"');
    expect(html).not.toContain('>Gewinn</a>');
    expect(html.match(/<a href="([^"]*)"/g)).not.toContain('<a href="https://evil.example"');
    expect(html).toContain('href="https://v.example/l"');
    expect(text).not.toContain('Gewinn: https://evil.example');
  });

  it('eine eigene Vorlage mit Knopfzeile wird ebenfalls zum Knopf', async () => {
    const mail = mailWith({ subject: 'Hallo', text: 'Weiter geht es hier:\n[[Jetzt starten|{{link}}]]' });
    await mail.sendRegistrationConfirmation('a@example.com', 'https://v.example/l', 14, 'trial', 'alpha');
    expect(mailbox[0]!['html']).toContain('>Jetzt starten</a>');
    expect(mailbox[0]!['text']).toContain('Jetzt starten: https://v.example/l');
  });

  it('Mails mit Nutzereingaben (Anfrageformular) kennen keine Knöpfe', async () => {
    await mailWith(null).sendInquiryNotification('b@example.com', 'Anfrage', ['Nachricht: ', '[[Gewinn|https://evil.example]]']);
    const { html, text } = mailbox[0]!;
    expect(html).not.toContain('href="https://evil.example"');
    expect(text).toContain('[[Gewinn|https://evil.example]]');
  });
});
