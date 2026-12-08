import type { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { PrismaService } from '../prisma/prisma.service';
import type { ManifestService } from '../manifest/manifest.service';
import { APP_MAIL, APP_MAIL_KINDS, checkAppMail, renderAppMail } from './app-mail-templates';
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
    expect(checkAppMail('intake', 'Hallo', 'Hier ist nichts.')).toContain('{{link}}');
    expect(checkAppMail('intake', 'Hallo', 'Hier: {{link}}')).toBeNull();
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

  it('lässt Link und Passwort nicht im Betreff zu', () => {
    expect(checkAppMail('intake', 'Euer Link {{link}}', '{{link}}')).toContain('Im Betreff');
    expect(checkAppMail('intake', 'Für {{organisation}}', '{{link}}')).toBeNull();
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
    expect(out.text).toBe('Verein x\ty\nz');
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

  it('macht aus Zeilenumbrüchen eingesetzter Werte im Betreff Leerzeichen (Header-Injektion)', () => {
    const out = renderAppMail({ subject: 'Für {{organisation}}', text: '{{organisation}}' }, { organisation: 'A\r\nBcc: x@example.com' });
    expect(out.subject).toBe('Für A Bcc: x@example.com');
    expect(out.subject).not.toMatch(/[\r\n]/);
    expect(out.text).toBe('A\nBcc: x@example.com');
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
    const mail = mailWith({ subject: 'Hallo {{organisation}}', text: 'Euer Link: {{link}} ({{app}}, {{tage}} Tage)' });
    await mail.sendIntakeLink('a@example.com', 'Verein', 'https://x/l', 14, 'alpha');
    expect(mailbox[0]!['subject']).toBe('Hallo Verein');
    expect(String(mailbox[0]!['text'])).toContain('Euer Link: https://x/l (Alpha, 14 Tage)');
  });

  it('die Verlängerungsmail trägt das neue Ende', async () => {
    const content = await mailWith(null).trialExtendedContent('Verein', '31.12.2098', 'alpha');
    expect(content.subject).toBe('Testphase verlängert bis 31.12.2098');
    expect(content.text).toContain('Alpha für Verein');
  });
});
