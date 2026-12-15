import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as nodemailer from 'nodemailer';
import { datePlusDays, today, toDate } from '@saas-instant/shared';
import type { AppsService } from '../apps/apps.service';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { RoleGuard } from '../common/guards/role.guard';
import { APP_MAIL, APP_MAIL_KINDS } from '../mail/app-mail-templates';
import { anyAppManifest, setTestBrand } from '../mail/layout/test-brand';
import { MailService } from '../mail/mail.service';
import { SubscriptionController } from '../subscriptions/subscription.controller';
import { SubscriptionService } from '../subscriptions/subscription.service';
import { truncateAuditLog } from '../test-support/gobd-cleanup';
import { cleanUp, disconnect, ensureApp, newPrefix, prisma, sendDouble } from '../test-support/company-provisioning';
import { recordSentMail } from '../mail/delivery-record';
import { AppMailTemplateService } from './app-mail-template.service';
import { AppSettingsController } from './app-settings.controller';
import { AppSettingsService } from './app-settings.service';
import { IntakeSendService } from '../intake/intake-send.service';
import type { IntakeAccessService } from '../intake/intake-access.service';

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

jest.setTimeout(60_000);

const PREFIX = newPrefix('appmail');
const SLUG = `${PREFIX}-a`;
const SOURCE = { ip: '203.0.113.7', userAgent: 'Jest-Integration' };
const user = { id: '', username: PREFIX };
const audit = new AuditService(prisma);
const templates = new AppMailTemplateService(prisma, audit);
const config = {
  get: (name: string, fallback?: string) =>
    ({ SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_TLS_ERZWINGEN: '0', SMTP_FROM: 'V <noreply@example.com>' })[name] ?? fallback,
} as unknown as ConfigService;
const mail = new MailService(config, anyAppManifest, prisma);
const subscriptions = new SubscriptionService(
  prisma,
  audit,
  sendDouble(),
  { ready: async () => undefined } as unknown as AppsService,
  undefined,
  undefined,
  undefined,
  mail,
);
let appId = '';
let mailbox: Record<string, unknown>[];

beforeAll(async () => {
  setTestBrand();
  const account = await prisma.user.create({ data: { name: 'Mail-Test', username: PREFIX, email: `${PREFIX}@example.com` } });
  user.id = account.id;
  appId = (await ensureApp(SLUG)).id;
});

beforeEach(() => {
  mailbox = [];
  createTransport.mockReturnValue({ sendMail: async (m: Record<string, unknown>) => void mailbox.push(m) });
});

afterAll(async () => {
  await truncateAuditLog(prisma);
  await cleanUp(PREFIX);
  await prisma.appMailTemplate.deleteMany({ where: { appId } });
  await prisma.priceTier.deleteMany({ where: { appId } });
  await prisma.priceList.deleteMany({ where: { appId } });
  await prisma.app.deleteMany({ where: { slug: SLUG } });
  await prisma.user.deleteMany({ where: { username: PREFIX } });
  await disconnect();
});

describe('Mailvorlagen je App: API', () => {
  it('liefert je Art den Standard, nicht angepasst, mit Platzhaltern', async () => {
    const list = await templates.list(SLUG);
    expect(list.map((t) => t.kind)).toEqual(APP_MAIL_KINDS);
    const intake = list.find((t) => t.kind === 'intake')!;
    expect(intake).toMatchObject({
      label: 'Aufnahmelink',
      subject: APP_MAIL.intake.subject,
      text: APP_MAIL.intake.text,
      standardSubject: APP_MAIL.intake.subject,
      standardText: APP_MAIL.intake.text,
      customized: false,
      requiredPlaceholders: ['link'],
    });
    expect(intake.placeholders).toContain('{{link}}'.slice(2, -2));
    expect(list.every((t) => !t.customized)).toBe(true);
  });

  it('speichert, zeigt „angepasst", schreibt Audit; Zurücksetzen löscht nur die Anpassung und schreibt Audit', async () => {
    const saved = await templates.save(SLUG, 'paused', { subject: 'Pause bei {{app}}', text: 'Hallo {{organisation}}' }, user, SOURCE);
    expect(saved).toMatchObject({ customized: true, subject: 'Pause bei {{app}}', standardSubject: APP_MAIL.paused.subject });
    expect((await templates.list(SLUG)).find((t) => t.kind === 'paused')!.customized).toBe(true);
    expect(await prisma.auditLog.count({ where: { actor: PREFIX, action: AUDIT_ACTION.appMailSaved } })).toBe(1);

    const reset = await templates.reset(SLUG, 'paused', user, SOURCE);
    expect(reset).toMatchObject({ customized: false, subject: APP_MAIL.paused.subject });
    expect(await prisma.appMailTemplate.count({ where: { appId } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { actor: PREFIX, action: AUDIT_ACTION.appMailReset } })).toBe(1);
    // Nochmals zurücksetzen: nichts mehr da, kein weiterer Eintrag.
    await templates.reset(SLUG, 'paused', user, SOURCE);
    expect(await prisma.auditLog.count({ where: { actor: PREFIX, action: AUDIT_ACTION.appMailReset } })).toBe(1);
  });

  it('lehnt fehlenden Pflicht-Platzhalter, unbekannte Platzhalter und Zeilenumbruch im Betreff mit 400 ab', async () => {
    const rejected = { errorCode: 'app_mail_invalid', status: 400 };
    await expect(templates.save(SLUG, 'intake', { subject: 'x', text: 'ohne Link' }, user, SOURCE)).rejects.toMatchObject(rejected);
    await expect(templates.save(SLUG, 'paused', { subject: 'x', text: '{{gibtsnicht}}' }, user, SOURCE)).rejects.toMatchObject(rejected);
    await expect(templates.save(SLUG, 'paused', { subject: 'x\nBcc: a@b.de', text: 'y' }, user, SOURCE)).rejects.toMatchObject(rejected);
    expect(await prisma.appMailTemplate.count({ where: { appId } })).toBe(0);
  });

  it('kennt unbekannte Art und unbekannte App nicht (404)', async () => {
    await expect(templates.save(SLUG, 'weihnachten', { subject: 'x', text: 'y' }, user, SOURCE)).rejects.toMatchObject({ status: 404 });
    await expect(templates.list('gibt-es-nicht')).rejects.toMatchObject({ errorCode: 'app_not_found' });
  });

  it('Rechte: alle drei Routen nur für Admin, staff bekommt 403', () => {
    const proto = AppSettingsController.prototype as unknown as Record<string, object>;
    const guard = new RoleGuard(new Reflector());
    for (const name of ['listMails', 'saveMail', 'resetMail']) {
      const context = (accessRole: string) =>
        ({
          getHandler: () => proto[name],
          getClass: () => AppSettingsController,
          switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u' }, accessRole }) }),
        }) as unknown as ExecutionContext;
      expect(() => guard.canActivate(context('staff'))).toThrow(expect.objectContaining({ status: 403 }));
      expect(guard.canActivate(context('admin'))).toBe(true);
    }
  });
});

describe('Testphase verlängern mit Benachrichtigung', () => {
  const actor = { userId: null, name: 'sam' };
  async function trial(label: string, email: string | null) {
    const company = await prisma.company.create({ data: { name: `${PREFIX} ${label}`, contactEmail: email } });
    const sub = await prisma.subscription.create({
      data: { companyId: company.id, appId, phase: 'trial', trialEndsAt: toDate(datePlusDays(today(), 5)) },
    });
    return { company, sub };
  }

  it('ohne notifyCustomer geht keine Mail hinaus', async () => {
    const { sub } = await trial('ohne', 'ohne@example.com');
    const result = await subscriptions.extendTrial(sub.id, { trialEndsAt: datePlusDays(today(), 20), note: 'x' }, actor, SOURCE);
    expect(result).toMatchObject({ notified: false, notifyReason: null });
    expect(mailbox).toHaveLength(0);
    expect(await prisma.mailDelivery.count({ where: { dedupeKey: { startsWith: `trial-extended:${sub.id}` } } })).toBe(0);
  });

  it('mit notifyCustomer geht die Mail an die Kontaktadresse, mit neuem Ende, und steht im Mail-Protokoll', async () => {
    const { sub } = await trial('mit', 'mit@example.com');
    const end = datePlusDays(today(), 20);
    const result = await subscriptions.extendTrial(sub.id, { trialEndsAt: end, note: 'x', notifyCustomer: true }, actor, SOURCE);
    expect(result).toMatchObject({ notified: true, notifyReason: null });
    // Das Ergebnis steht im Audit-Log, ebenso der Wunsch am Verlängerungs-Eintrag.
    const entries = await prisma.auditLog.findMany({ where: { objectId: sub.id } });
    expect(entries.find((e) => e.action === AUDIT_ACTION.trialExtended)!.afterValue).toMatchObject({ notifyCustomer: true });
    expect(entries.find((e) => e.action === AUDIT_ACTION.trialExtensionMail)!.afterValue).toEqual({
      notifyCustomer: true,
      notified: true,
      reason: null,
    });
    expect(mailbox).toHaveLength(1);
    expect(mailbox[0]!['to']).toBe('mit@example.com');
    expect(String(mailbox[0]!['subject'])).toMatch(/^Testphase verlängert bis \d{2}\.\d{2}\.\d{4}$/);
    const rows = await prisma.mailDelivery.findMany({ where: { dedupeKey: `trial-extended:${sub.id}:${end}` } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ deliveryStatus: 'sent', channel: 'transactional', appId });
  });

  it('nimmt die angepasste Vorlage der App', async () => {
    await templates.save(SLUG, 'trial_extended', { subject: 'Mehr Zeit bis {{ende}}', text: 'Ende: {{ende}} bei {{organisation}}' }, user, SOURCE);
    const { sub } = await trial('angepasst', 'angepasst@example.com');
    await subscriptions.extendTrial(sub.id, { trialEndsAt: datePlusDays(today(), 21), note: 'x', notifyCustomer: true }, actor, SOURCE);
    expect(String(mailbox[0]!['subject'])).toMatch(/^Mehr Zeit bis \d{2}\.\d{2}\.\d{4}$/);
    expect(String(mailbox[0]!['text'])).toContain(`bei ${PREFIX} angepasst`);
    await templates.reset(SLUG, 'trial_extended', user, SOURCE);
  });

  it('ist je Abo und neuem Ende idempotent: derselbe Schlüssel löst keine zweite Mail aus', async () => {
    const { sub } = await trial('doppelt', 'doppelt@example.com');
    const end = datePlusDays(today(), 22);
    await subscriptions.extendTrial(sub.id, { trialEndsAt: end, note: 'x', notifyCustomer: true }, actor, SOURCE);
    // Dieselbe Verlängerung ein zweites Mal (etwa nach Rückstellung des Datums): der Schlüssel gilt noch.
    await prisma.subscription.update({ where: { id: sub.id }, data: { trialEndsAt: toDate(datePlusDays(today(), 5)) } });
    const again = await subscriptions.extendTrial(sub.id, { trialEndsAt: end, note: 'y', notifyCustomer: true }, actor, SOURCE);
    expect(again).toMatchObject({ notified: false, notifyReason: 'already_sent' });
    expect(mailbox).toHaveLength(1);
  });

  it.each([['leer-str', ''], ['blank', '   ']])('mit leerer Kontaktadresse (%s) wie ohne Adresse: kein Fehler, keine Mail', async (name, address) => {
    const { sub } = await trial(name, address);
    const result = await subscriptions.extendTrial(sub.id, { trialEndsAt: datePlusDays(today(), 24), note: 'x', notifyCustomer: true }, actor, SOURCE);
    expect(result).toMatchObject({ notified: false, notifyReason: 'no_address' });
    expect(mailbox).toHaveLength(0);
  });

  it('ohne Kontaktadresse bleibt die Verlängerung gültig und es geht nichts hinaus', async () => {
    const { sub } = await trial('leer', null);
    const result = await subscriptions.extendTrial(sub.id, { trialEndsAt: datePlusDays(today(), 23), note: 'x', notifyCustomer: true }, actor, SOURCE);
    expect(result).toMatchObject({ notified: false, notifyReason: 'no_address' });
    expect(mailbox).toHaveLength(0);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).trialEndsAt).toEqual(toDate(datePlusDays(today(), 23)));
  });

  it('höchstens drei Mails je Abo und Tag: darüber wird verlängert, aber ohne Mail und mit Grund in der Antwort', async () => {
    const { company, sub } = await trial('limit', 'limit@example.com');
    await prisma.mailDelivery.createMany({
      data: [1, 2, 3].map((n) => ({
        companyId: company.id,
        recipientAddress: 'limit@example.com',
        channel: 'transactional' as const,
        subject: 'x',
        contentSnapshot: 'x',
        deliveryStatus: 'sent' as const,
        dedupeKey: `trial-extended:${sub.id}:alt-${n}`,
      })),
    });
    const end = datePlusDays(today(), 25);
    const result = await subscriptions.extendTrial(sub.id, { trialEndsAt: end, note: 'x', notifyCustomer: true }, actor, SOURCE);
    expect(result).toMatchObject({ trialEndsAt: end, notified: false, notifyReason: 'daily_limit' });
    expect(mailbox).toHaveLength(0);
    const mailEntry = await prisma.auditLog.findFirst({ where: { objectId: sub.id, action: AUDIT_ACTION.trialExtensionMail } });
    expect(mailEntry!.afterValue).toEqual({ notifyCustomer: true, notified: false, reason: 'daily_limit' });
  });

  it('das Tageslimit gilt auch bei gleichzeitigen Aufrufen: sechs parallele Versuche, genau drei Mails', async () => {
    const { sub } = await trial('parallel', 'parallel@example.com');
    const send = (subscriptions as unknown as { sendTrialExtended: (id: string, end: string) => Promise<{ notified: boolean; notifyReason: string | null }> }).sendTrialExtended.bind(subscriptions);
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => send(sub.id, datePlusDays(today(), 30 + n))));
    expect(results.filter((r) => r.notified)).toHaveLength(3);
    expect(results.filter((r) => r.notifyReason === 'daily_limit')).toHaveLength(3);
    expect(mailbox).toHaveLength(3);
  });

  it('die Route ist gedrosselt (5 je Minute)', () => {
    const handler = (SubscriptionController.prototype as unknown as Record<string, object>)['extendTrial']!;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(5);
  });

  it('ein Versandfehler macht die Verlängerung nicht rückgängig; die Zeile steht als fehlgeschlagen im Protokoll', async () => {
    createTransport.mockReturnValue({
      sendMail: async () => {
        throw new Error('Relay down');
      },
    });
    const { sub } = await trial('fehler', 'fehler@example.com');
    const end = datePlusDays(today(), 24);
    const result = await subscriptions.extendTrial(sub.id, { trialEndsAt: end, note: 'x', notifyCustomer: true }, actor, SOURCE);
    expect(result).toMatchObject({ trialEndsAt: end, notified: false, notifyReason: 'send_failed' });
    const [row] = await prisma.mailDelivery.findMany({ where: { companyId: sub.companyId } });
    expect(row).toMatchObject({ deliveryStatus: 'failed', dedupeKey: null });
  });
});

describe('Ergänzte Felder', () => {
  it('priceTierCount zählt nur nicht archivierte Stufen; priceTierLabel gilt auch für archivierte', async () => {
    await prisma.priceTier.deleteMany({ where: { appId } });
    const tier = { monthlyCent: 100, halfYearlyCent: 500, yearlyCent: 900, setupCent: 0, maxPersons: null };
    await prisma.priceTier.createMany({
      data: [
        { appId, key: 'aktiv', label: 'Aktive Stufe', sortOrder: 1, ...tier },
        { appId, key: 'alt', label: 'Alte Stufe', sortOrder: 2, archivedAt: new Date(), ...tier },
      ],
    });
    const settings = new AppSettingsService(prisma, audit);
    expect((await settings.list()).find((a) => a.slug === SLUG)!.priceTierCount).toBe(1);

    const company = await prisma.company.create({ data: { name: `${PREFIX} Stufe` } });
    const withTier = await prisma.subscription.create({ data: { companyId: company.id, appId, phase: 'paying', priceTier: 'alt' } });
    const list = await subscriptions.list(company.id);
    expect(list.find((s) => s.id === withTier.id)).toMatchObject({ priceTier: 'alt', priceTierLabel: 'Alte Stufe' });
    await prisma.subscription.update({ where: { id: withTier.id }, data: { priceTier: null } });
    expect((await subscriptions.list(company.id))[0]!.priceTierLabel).toBeNull();
  });
});

describe('Nachweis im Mail-Protokoll', () => {
  it('Aufnahmelink: tatsächlicher Betreff, gerenderter Text, der Link maskiert', async () => {
    await templates.save(SLUG, 'intake', { subject: 'Angepasst für {{organisation}}', text: 'Euer Link: {{link}} ({{tage}} Tage)' }, user, SOURCE);
    const company = await prisma.company.create({ data: { name: `${PREFIX} Aufnahme` } });
    const accesses = { create: async () => ({ token: 'GEHEIMES-TOKEN', accessId: 'a', expiresAt: new Date() }), noteSend: async () => undefined };
    const send = new IntakeSendService(config, audit, mail, accesses as unknown as IntakeAccessService, prisma);
    const result = await send.send(company.id, `${PREFIX} Aufnahme`, 'aufnahme@example.com', { name: 'sam', userId: null }, false, SLUG);
    expect(result.sent).toBe(true);
    expect(String(mailbox[0]!['text'])).toContain('GEHEIMES-TOKEN');
    const [row] = await prisma.mailDelivery.findMany({ where: { companyId: company.id } });
    expect(row).toMatchObject({ subject: `Angepasst für ${PREFIX} Aufnahme`, deliveryStatus: 'sent', appId });
    expect(row!.contentSnapshot).toBe('Euer Link: [nicht gespeichert] (14 Tage)');
    expect(row!.contentSnapshot).not.toContain('GEHEIMES-TOKEN');
    await templates.reset(SLUG, 'intake', user, SOURCE);
  });

  it('Absage: Zeile im Protokoll mit dem gerenderten Text', async () => {
    const company = await prisma.company.create({ data: { name: `${PREFIX} Absage` } });
    const sent = await mail.sendRegistrationRejected('absage@example.com', `${PREFIX} Absage`, SLUG);
    await recordSentMail(prisma, { companyId: company.id, appSlug: SLUG, email: 'absage@example.com', mail: sent });
    const [row] = await prisma.mailDelivery.findMany({ where: { companyId: company.id } });
    expect(row).toMatchObject({ subject: 'Zu eurer Buchung', deliveryStatus: 'sent', appId });
    expect(row!.contentSnapshot).toContain(`für ${PREFIX} Absage nicht annehmen`);
  });

  it('Demo-Zugang: der Schnappschuss enthält das Passwort nicht, die Mail schon', async () => {
    const demoConfig = {
      get: (name: string, fallback?: string) =>
        ({ DEMO_URL: 'https://demo.example', DEMO_LOGIN_USER: 'demo', DEMO_LOGIN_PASS: 'GEHEIMES-PASSWORT', SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_TLS_ERZWINGEN: '0', SMTP_FROM: 'V <noreply@example.com>' })[name] ?? fallback,
    } as unknown as ConfigService;
    const sent = await new MailService(demoConfig, anyAppManifest, prisma).sendDemoAccess('d@example.com', SLUG);
    expect(String(mailbox[0]!['text'])).toContain('GEHEIMES-PASSWORT');
    expect(sent.snapshot).toContain('Passwort:   [nicht gespeichert]');
    expect(sent.snapshot).not.toContain('GEHEIMES-PASSWORT');
    expect(sent.snapshot).toContain('demo');
  });
});
