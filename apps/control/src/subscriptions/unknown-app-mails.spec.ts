import type { ConfigService } from '@nestjs/config';
import { datePlusDays, today, toDate } from '@saas-instant/shared';
import * as nodemailer from 'nodemailer';
import { MAIL_PRESET } from '../manifest/sections/mail';
import type { ManifestService } from '../manifest/manifest.service';
import { MailAppUnknownError, MailService } from '../mail/mail.service';
import { applyMailBrand } from '../mail/mail-brand';
import { noAppBrand, setTestBrand } from '../mail/layout/test-brand';
import { PauseService } from './pause.service';
import { SubscriptionService } from './subscription.service';
import { TrialReminderService } from './trial-reminder.service';

/**
 * Ablehnungspfad bei Pause, Verlängerung, Demo und Erinnerungsschleife: Eine Firma mit unbekannter App bekommt keine
 * Mail und keinen Nachweis einer gesendeten Mail, eine Firma mit bekannter App bekommt sie.
 */

beforeAll(() => setTestBrand());

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

const CONFIG: Record<string, string> = {
  SMTP_HOST: 'mailpit',
  SMTP_PORT: '1025',
  SMTP_TLS_ERZWINGEN: '0',
  SMTP_FROM: 'Verwaltung <noreply@example.com>',
  DEMO_URL: 'https://demo.example.com',
  DEMO_LOGIN_USER: 'demo',
  DEMO_LOGIN_PASS: 'demo-pass',
};
const config = { get: (name: string, fallback?: string) => CONFIG[name] ?? fallback } as unknown as ConfigService;
const manifest = {
  app: (slug: string) => (slug === 'alpha' ? { product: { name: 'Alpha' }, mail: noAppBrand('Alpha Team') } : undefined),
  icon: () => undefined,
} as unknown as ManifestService;

let mailbox: Record<string, unknown>[];
beforeEach(() => {
  mailbox = [];
  createTransport.mockReturnValue({ sendMail: async (m: Record<string, unknown>) => void mailbox.push(m) });
});

const company = { name: 'Verein', contactEmail: 'a@example.com' };
const mailService = () => new MailService(config, manifest);
/** Zeilen von `mailDelivery`, die nach dem Versand auf `sent` gesetzt wurden. */
const deliveries = () => ({ create: jest.fn().mockResolvedValue({ id: 'd1' }), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 0 }) });

describe('Pause-Mitteilung', () => {
  const run = async (slug: string) => {
    const mailDelivery = deliveries();
    const prisma = {
      subscription: { findUnique: async () => ({ phase: 'paused', companyId: 'c1', appId: 'a1', lastPhaseChangeAt: new Date(), app: { slug }, company }) },
      mailDelivery,
    };
    await new PauseService(prisma as never, {} as never, {} as never, mailService()).notifyPaused('s1');
    return mailDelivery;
  };

  it('unbekannte App: keine Mail, keine Zeile im Protokoll', async () => {
    const mailDelivery = await run('unbekannt');
    expect(mailbox).toEqual([]);
    expect(mailDelivery.create).not.toHaveBeenCalled();
  });

  it('bekannte App: die Mail geht hinaus', async () => {
    await run('alpha');
    expect(mailbox).toHaveLength(1);
  });
});

describe('Mitteilung Testphase verlängert', () => {
  const run = async (slug: string) => {
    const mailDelivery = deliveries();
    const tx = { $executeRaw: async () => 1, mailDelivery: { count: async () => 0, create: mailDelivery.create } };
    const prisma = {
      subscription: { findUnique: async () => ({ companyId: 'c1', appId: 'a1', app: { slug }, company }) },
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
      mailDelivery,
    };
    const service = new SubscriptionService(prisma as never, {} as never, {} as never, {} as never, undefined, undefined, undefined, mailService());
    const notice = await service['sendTrialExtended']('s1', '2026-12-31');
    return { notice, mailDelivery };
  };

  it('unbekannte App: keine Mail, keine Zeile im Protokoll, Meldung „nicht gesendet"', async () => {
    const { notice, mailDelivery } = await run('unbekannt');
    expect(notice.notified).toBe(false);
    expect(mailbox).toEqual([]);
    expect(mailDelivery.create).not.toHaveBeenCalled();
  });

  it('bekannte App: die Mail geht hinaus', async () => {
    const { notice } = await run('alpha');
    expect(notice.notified).toBe(true);
    expect(mailbox).toHaveLength(1);
  });
});

describe('Demo-Zugang', () => {
  it('unbekannte App: MailAppUnknownError, nichts geht hinaus', async () => {
    await expect(mailService().sendDemoAccess('a@example.com', 'unbekannt')).rejects.toBeInstanceOf(MailAppUnknownError);
    expect(mailbox).toEqual([]);
  });

  it('bekannte App: die Mail geht hinaus', async () => {
    await mailService().sendDemoAccess('a@example.com', 'alpha');
    expect(mailbox).toHaveLength(1);
  });
});

describe('Erinnerungsschleife', () => {
  it('überspringt die Firma mit unbekannter App (zählt sie als fehlgeschlagen), die Firma mit bekannter App bekommt die Mail', async () => {
    const mailDelivery = deliveries();
    const row = (id: string, slug: string) => ({
      id,
      startedAt: null,
      trialEndsAt: toDate(datePlusDays(today(), 3)),
      appId: `app-${slug}`,
      app: { slug },
      companyId: `c-${id}`,
      company,
    });
    const prisma = { subscription: { findMany: async () => [row('s1', 'unbekannt'), row('s2', 'alpha')] }, mailDelivery };
    const result = await new TrialReminderService(prisma as never, { log: jest.fn() } as never, mailService()).sendDue();

    expect(result).toEqual({ sent: 1, skipped: 0, failed: 1 });
    expect(mailbox).toHaveLength(1);
    // Nur die bekannte App hat eine Zeile im Protokoll angelegt.
    expect(mailDelivery.create).toHaveBeenCalledTimes(1);
    expect(mailDelivery.create.mock.calls[0]![0].data.appId).toBe('app-alpha');
  });
});

describe('Admin-Mails', () => {
  it('tragen den Namen der Verwaltung und nie den einer App', async () => {
    applyMailBrand({
      admin: { mail: MAIL_PRESET },
      displayName: 'Betreiber Verwaltung',
    } as unknown as ManifestService);
    await mailService().sendVaultLockedNote('a@example.com', 'https://verwaltung.example.com/unlock');
    const all = `${String(mailbox[0]!['subject'])}${String(mailbox[0]!['text'])}${String(mailbox[0]!['html'])}`;
    expect(all).toContain('Betreiber Verwaltung');
    expect(all).not.toContain('Alpha');
  });
});
