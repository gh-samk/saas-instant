import type { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { ManifestService } from '../manifest/manifest.service';
import { noAppBrand, setTestBrand, TEST_BRAND } from './layout/test-brand';
import { MailAppUnknownError, MailService } from './mail.service';

beforeAll(() => setTestBrand());

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

const PNG = { mime: 'image/png', data: Buffer.alloc(8) };
const SVG = { mime: 'image/svg+xml', data: Buffer.alloc(8) };

const APPS = {
  // Zwei Apps mit eigener Marke, eine ohne Markenwerte.
  alpha: {
    product: { name: 'Alpha' },
    mail: {
      ...noAppBrand('Alpha'),
      accentColor: '#2d5366',
      websiteUrl: 'https://alpha.example',
      legalLinks: [
        { text: 'Impressum', url: 'https://alpha.example/impressum/' },
        { text: 'Datenschutz', url: 'https://alpha.example/datenschutz/' },
      ],
      imprint: 'Alpha-Anbieter · Weg 1 · 12345 Ort',
    },
  },
  beta: {
    product: { name: 'Beta <b>&' },
    mail: { ...noAppBrand('Beta'), accentColor: '#8b1d1d', imprint: 'Beta "Zeile" <script>' },
  },
  plain: { product: { name: 'Plain' }, mail: noAppBrand('Plain') },
} as const;
const ICONS: Record<string, typeof PNG> = { alpha: PNG, beta: SVG };

function service(base = 'https://verwaltung.example') {
  return new MailService(
    {
      get: (name: string, fallback?: string) =>
        ({ SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_TLS_ERZWINGEN: '0', CONTROL_APP_URL: base })[name] ?? fallback,
    } as unknown as ConfigService,
    {
      app: (slug: string) => (APPS as Record<string, unknown>)[slug],
      icon: (slug: string) => ICONS[slug],
    } as unknown as ManifestService,
  );
}

describe('Kundenmails im Rahmen der jeweiligen App', () => {
  let mailbox: Record<string, string>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({ sendMail: async (m: Record<string, string>) => void mailbox.push(m) });
  });
  const send = (slug: string, base?: string) =>
    service(base).sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', slug);

  it('rendert Name, Farbe, PNG-Icon, Webseite, Rechtslinks und Anbieterzeile der App - in HTML und Text', async () => {
    await send('alpha');
    const { html, text } = mailbox[0]!;
    expect(html).toContain('color:#2d5366;');
    expect(html).toContain('<img src="https://verwaltung.example/api/apps/alpha/mail-icon.png"');
    expect(html).toMatch(/>Alpha<\/p>/);
    expect(html).toContain('href="https://alpha.example"');
    expect(html).toContain('href="https://alpha.example/datenschutz/"');
    expect(html).toContain('Alpha-Anbieter');
    // Nichts vom Haus in der Fusszeile.
    expect(html).not.toContain('Beispiel GmbH');
    expect(html).not.toContain('example.com/impressum');
    expect(text).toContain('Alpha-Anbieter · Weg 1 · 12345 Ort');
    expect(text).toContain('https://alpha.example/impressum/');
    expect(text).not.toContain('Beispiel GmbH');
  });

  it('setzt den Knopf in die Akzentfarbe der App, mit Linie unter dem Kopf; ohne Akzent die Farbe des Hauses', async () => {
    await send('alpha');
    await send('plain');
    const [alpha, plain] = mailbox;
    expect(alpha!['html']).toMatch(/<td bgcolor="#2d5366" height="44"/);
    expect(alpha!['html']).toContain('>Anfrage bestätigen</a>');
    expect(alpha!['html'].indexOf('border-bottom:1px solid')).toBeLessThan(alpha!['html'].indexOf('>Anfrage bestätigen</a>'));
    expect(plain!['html']).toMatch(/<td bgcolor="#0369a1" height="44"/);
  });

  it('escaped Name und Anbieterzeilen aus dem Manifest; ein SVG-Icon kommt nicht in die Mail', async () => {
    await send('beta');
    const { html } = mailbox[0]!;
    expect(html).toContain('>Beta &lt;b&gt;&amp;</p>');
    expect(html).toContain('Beta&nbsp;&quot;Zeile&quot;&nbsp;&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
  });

  it('ohne appSlug oder mit unbekannter App geht nichts hinaus; eine App ohne Markenwerte trägt ihren Namen im Rahmen des Hauses', async () => {
    await expect(send(undefined as never)).rejects.toBeInstanceOf(MailAppUnknownError);
    await expect(send('gibt-es-nicht')).rejects.toBeInstanceOf(MailAppUnknownError);
    expect(mailbox).toEqual([]);
    await send('plain');
    const [plain] = mailbox;
    // Der Text unterscheidet sich nur im App-Platzhalter des Mailwortlauts, nicht im Rahmen.
    expect(plain!['html']).toContain('>Plain</p>');
    expect(plain!['html']).toContain('Beispiel GmbH');
    expect(plain!['html']).not.toContain('<img');
  });

  it('zeigt das Icon nicht, wenn die Verwaltung nicht unter https erreichbar ist', async () => {
    await send('alpha', 'http://localhost:3000');
    expect(mailbox[0]!['html']).not.toContain('<img');
    expect(mailbox[0]!['html']).toContain('color:#2d5366;');
  });
});
