import type { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { ManifestService } from '../manifest/manifest.service';
import type { AppMailManifest } from '../manifest/sections/mail';
import { noAppBrand, setTestBrand } from './layout/test-brand';
import { MailAppUnknownError, MailService } from './mail.service';

beforeAll(() => setTestBrand());

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

const CONFIG: Record<string, string> = {
  SMTP_HOST: 'mailpit',
  SMTP_PORT: '1025',
  SMTP_TLS_ERZWINGEN: '0',
  SMTP_FROM: 'Verwaltung <noreply@example.com>',
};
const APPS: Record<string, { product: { name: string }; mail: AppMailManifest }> = {
  alpha: { product: { name: 'Alpha' }, mail: noAppBrand('Alpha Team') },
  beta: { product: { name: 'Beta' }, mail: noAppBrand('Beta Büro') },
};
const service = () =>
  new MailService(
    { get: (name: string, fallback?: string) => CONFIG[name] ?? fallback } as unknown as ConfigService,
    { app: (slug: string) => APPS[slug], icon: () => undefined } as unknown as ManifestService,
  );

describe('Absender und Produktname je App', () => {
  let mailbox: Record<string, unknown>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({
      sendMail: async (message: Record<string, unknown>) => void mailbox.push(message),
    });
  });

  it('Bestätigungs- und Einrichtungslink tragen Absendername und Produktname der App', async () => {
    const mail = service();
    await mail.sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', 'alpha');
    await mail.sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', 'beta');
    await mail.sendSetupLink('a@example.com', 'Verein', 'https://x/s', 'https://i.example.com', 'beta');

    expect(mailbox.map((m) => m['from'])).toEqual([
      { name: 'Alpha Team', address: 'noreply@example.com' },
      { name: 'Beta Büro', address: 'noreply@example.com' },
      { name: 'Beta Büro', address: 'noreply@example.com' },
    ]);
    expect(String(mailbox[0]!['text'])).toContain('Testphase von Alpha');
    expect(String(mailbox[1]!['text'])).toContain('Testphase von Beta');
    expect(String(mailbox[2]!['text'])).toContain('die Beta-Instanz');
    expect(String(mailbox[0]!['text'])).not.toContain('Beta');
  });

  it('ein Absendername mit Sonderzeichen bleibt Anzeigename und ändert nie die Adresse', async () => {
    APPS['evil'] = { product: { name: 'Evil' }, mail: noAppBrand('Foo <spy@evil.example>') };
    await service().sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', 'evil');
    expect(mailbox[0]!['from']).toEqual({ name: 'Foo <spy@evil.example>', address: 'noreply@example.com' });
    delete APPS['evil'];
  });

  it('ohne App oder mit unbekannter App geht nichts hinaus, statt auf die Marke der Verwaltung zu fallen', async () => {
    const mail = service();
    await expect(mail.sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', undefined as never)).rejects.toBeInstanceOf(MailAppUnknownError);
    await expect(mail.sendRegistrationConfirmation('a@example.com', 'https://x/l', 14, 'trial', 'gibt-es-nicht')).rejects.toBeInstanceOf(MailAppUnknownError);
    await expect(mail.sendTrialReminder('a@example.com', { subject: 's', text: 't' }, 'gibt-es-nicht')).rejects.toBeInstanceOf(MailAppUnknownError);
    expect(mailbox).toEqual([]);
  });
});
