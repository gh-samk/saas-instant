import type { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { ManifestService } from '../manifest/manifest.service';
import type { AppMailManifest } from '../manifest/sections/mail';
import { MailAppUnknownError, MailService } from '../mail/mail.service';
import { noAppBrand, setTestBrand } from '../mail/layout/test-brand';
import { InstanceContractService } from './instance-contract.service';
import { InvitationSendService } from './invitation-send.service';

beforeAll(() => setTestBrand());

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

const CONFIG: Record<string, string> = {
  SMTP_HOST: 'mailpit',
  SMTP_PORT: '1025',
  SMTP_TLS_ERZWINGEN: '0',
  SMTP_FROM: 'Verwaltung <noreply@example.com>',
};
const brand = (senderName: string, accentColor: string): AppMailManifest => ({ ...noAppBrand(senderName), accentColor });
const APPS = {
  hysocial: {
    product: { name: 'HySocial' },
    mail: brand('HySocial Team', '#ff0066'),
    provisioning: { instanceDomainBase: 'hysocial.example', subdomainPattern: '{slug}.{base}', setupPath: '/setup' },
  },
  termind: {
    product: { name: 'Termind' },
    mail: brand('Termind Büro', '#0066ff'),
    provisioning: { instanceDomainBase: 'termind.example', subdomainPattern: '{slug}.{base}', setupPath: '/setup' },
  },
} as Record<string, { product: { name: string }; mail: AppMailManifest; provisioning: object }>;
const manifest = { app: (slug: string) => APPS[slug], icon: () => undefined, provisioning: undefined } as unknown as ManifestService;
const config = { get: (name: string, fallback?: string) => CONFIG[name] ?? fallback } as unknown as ConfigService;

// EINE Firma, zwei Abos: hysocial (Aufbau gescheitert) und termind (aktiv).
const SUBSCRIPTIONS: Record<string, { app: { slug: string }; instance: object }> = {
  s1: { app: { slug: 'hysocial' }, instance: { id: 'i1', subdomain: 'echt-unperfekt', status: 'provisioning', setupTokenEncrypted: 'x', setupCompletedAt: null, metrics: [] } },
  s2: { app: { slug: 'termind' }, instance: { id: 'i2', subdomain: 'samkuem', status: 'active', setupTokenEncrypted: 'x', setupCompletedAt: null, metrics: [] } },
};

function build() {
  const prisma = {
    subscription: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        companyId: 'o1',
        company: { name: 'echt unperfekt', contactEmail: 'anna@example.com' },
        ...SUBSCRIPTIONS[where.id],
      }),
    },
    mailDelivery: { create: jest.fn().mockResolvedValue({}) },
  };
  return new InvitationSendService(
    prisma as never,
    { log: jest.fn() } as never,
    { decrypt: () => 'geheim' } as never,
    new InstanceContractService(config, manifest),
    new MailService(config, manifest),
  );
}

describe('Einrichtungslink bei einer Firma mit zwei Abos', () => {
  let mailbox: Record<string, unknown>[];
  beforeEach(() => {
    mailbox = [];
    createTransport.mockReturnValue({ sendMail: async (m: Record<string, unknown>) => void mailbox.push(m) });
  });

  it('das termind-Abo trägt nur Name, Absender, Farbe und Adresse von termind', async () => {
    expect(await build().send('s2', { name: 'sam', userId: null }, { ip: null, userAgent: null })).toEqual({
      sent: true,
      email: 'anna@example.com',
    });

    const sent = mailbox[0]!;
    const all = `${String(sent['text'])}${String(sent['html'])}`;
    expect(sent['from']).toEqual({ name: 'Termind Büro', address: 'noreply@example.com' });
    expect(all).toContain('Termind');
    expect(all).toContain('https://samkuem.termind.example');
    expect(all).toContain('#0066ff');
    expect(all).not.toMatch(/HySocial|hysocial|#ff0066/);
  });

  it('eine App, die das Manifest nicht kennt, sendet nicht und meldet es laut', async () => {
    SUBSCRIPTIONS['s3'] = { ...SUBSCRIPTIONS['s2']!, app: { slug: 'unbekannt' } };
    await expect(build().send('s3', { name: 'sam', userId: null }, { ip: null, userAgent: null })).rejects.toBeInstanceOf(MailAppUnknownError);
    expect(mailbox).toEqual([]);
  });
});
