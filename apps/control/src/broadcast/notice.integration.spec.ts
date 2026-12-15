import { randomUUID } from 'crypto';
import { BroadcastSendController } from './broadcast-send.controller';
import { signPreview } from './preview-token';
import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { ManifestService } from '../manifest/manifest.service';
import type { AppMailManifest } from '../manifest/sections/mail';
import { noAppBrand, setTestBrand } from '../mail/layout/test-brand';
import { MailService } from '../mail/mail.service';
import { cleanUp, createCompany, disconnect, ensureApp, newPrefix, prisma } from '../test-support/company-provisioning';
import { truncateAuditLog } from '../test-support/gobd-cleanup';
import { NoRecipientError } from './broadcast.errors';
import { NoticeService } from './notice.service';
import { MAX_ATTEMPTS, QueueService } from './queue.service';

/**
 * Mitteilungen je App gegen eine ECHTE Datenbank: wer sie bekommt, wie sie aussehen, was im Protokoll steht.
 * Der Postausgang (nodemailer) ist eine Attrappe, alles andere ist echt.
 */

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

jest.setTimeout(60_000);

const PREFIX = newPrefix('notice');
const SLUG_A = `${PREFIX}-a`;
const SLUG_B = `${PREFIX}-b`;
const ACTOR = { userId: null, name: 'sam' };
const SOURCE = { ip: '203.0.113.7', userAgent: 'Jest-Integration' };
const ADDRESS = (label: string) => `${label}.${PREFIX}@example.com`;

const BRANDS: Record<string, { product: { name: string }; mail: AppMailManifest }> = {
  [SLUG_A]: { product: { name: 'Alpha' }, mail: noAppBrand('Alpha Team') },
  [SLUG_B]: { product: { name: 'Beta' }, mail: noAppBrand('Beta Büro') },
};
const manifest = { app: (slug: string) => BRANDS[slug], icon: () => undefined } as unknown as ManifestService;
const config = {
  get: (name: string, fallback?: string) =>
    ({ SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_TLS_ERZWINGEN: '0', SMTP_FROM: 'Verwaltung <noreply@example.com>' })[name] ?? fallback,
} as unknown as ConfigService;

const audit = new AuditService(prisma);
const mail = new MailService(config, manifest, prisma);
const notices = new NoticeService(prisma, audit, mail);
const queue = new QueueService(prisma, audit, config, mail, notices);

let mailbox: Record<string, unknown>[];
let failures: (() => Error | null)[];

beforeAll(async () => {
  setTestBrand();
  await ensureApp(SLUG_A);
  await ensureApp(SLUG_B);
  await seed();
});

beforeEach(() => {
  mailbox = [];
  failures = [];
  createTransport.mockReturnValue({
    sendMail: async (message: Record<string, unknown>) => {
      const failure = failures.shift()?.() ?? null;
      if (failure !== null) throw failure;
      mailbox.push(message);
    },
  });
});

afterAll(async () => {
  await truncateAuditLog(prisma);
  await cleanUp(PREFIX);
  await prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } });
  await prisma.priceTier.deleteMany({ where: { app: { slug: { startsWith: PREFIX } } } });
  await prisma.priceList.deleteMany({ where: { app: { slug: { startsWith: PREFIX } } } });
  await prisma.app.deleteMany({ where: { slug: { startsWith: PREFIX } } });
  await disconnect();
});

async function subscribe(
  label: string,
  slug: string,
  phase: 'inquiry' | 'demo' | 'trial' | 'paying' | 'paused' | 'exempt' | 'ended',
  extra: { registrationKind?: 'trial' | 'paid' | 'demo'; confirmedAt?: Date | null; contactEmail?: string | null } = {},
) {
  const { contactEmail, ...subscription } = extra;
  const company = await createCompany(`${PREFIX} ${label}`, {
    contactEmail: contactEmail === undefined ? ADDRESS(label) : contactEmail,
  });
  await prisma.subscription.deleteMany({ where: { companyId: company.id } });
  const app = await prisma.app.findUniqueOrThrow({ where: { slug } });
  await prisma.subscription.create({ data: { companyId: company.id, appId: app.id, phase, ...subscription } });
  return company;
}

/** Fünf Organisationen, die die Mitteilung an App A bekommen, und sieben, die sie nicht bekommen dürfen. */
async function seed() {
  await subscribe('trial', SLUG_A, 'trial');
  await subscribe('paying', SLUG_A, 'paying', { registrationKind: 'paid', confirmedAt: new Date() });
  await subscribe('paused', SLUG_A, 'paused');
  await subscribe('exempt', SLUG_A, 'exempt');
  // Pausiert, Kontaktadresse wartet auf Bestätigung der NEUEN Adresse: die alte, bestätigte gilt weiter.
  const changing = await subscribe('changing', SLUG_A, 'paying');
  const appA = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
  await prisma.emailConfirmation.create({
    data: { kind: 'contact_change', companyId: changing.id, appId: appA.id, tokenHash: `h-${PREFIX}`, expiresAt: new Date(Date.now() + 86_400_000), newEmail: ADDRESS('neu') },
  });

  await subscribe('unconfirmed', SLUG_A, 'trial', { registrationKind: 'trial', confirmedAt: null });
  await subscribe('demo', SLUG_A, 'demo');
  await subscribe('inquiry', SLUG_A, 'inquiry');
  await subscribe('ended', SLUG_A, 'ended');
  await subscribe('other-app', SLUG_B, 'paying');
  await subscribe('no-address', SLUG_A, 'paying', { contactEmail: null });
}

const ALLOWED = ['trial', 'paying', 'paused', 'exempt', 'changing'].map(ADDRESS).sort();

describe('Empfänger einer Mitteilung', () => {
  it('sind die bestätigten Kontaktadressen der Organisationen mit laufendem oder pausiertem Abo DIESER App', async () => {
    const recipients = await notices.recipients(SLUG_A);
    expect(recipients.map((r) => r.email).sort()).toEqual(ALLOWED);
  });

  it('nie: unbestätigte Registrierung, Demo, Anfrage, beendet, fremde App, ohne Adresse, noch unbestätigte neue Adresse', async () => {
    const emails = (await notices.recipients(SLUG_A)).map((r) => r.email);
    for (const label of ['unconfirmed', 'demo', 'inquiry', 'ended', 'other-app', 'neu']) expect(emails).not.toContain(ADDRESS(label));
    expect(emails.every((email) => email.includes('@'))).toBe(true);
    expect((await notices.recipients(SLUG_B)).map((r) => r.email)).toEqual([ADDRESS('other-app')]);
  });

  it('Vorschau: Empfängerzahl, Fußtext und Design der App, kein Abmeldelink; verschickt und schreibt nichts', async () => {
    const before = await prisma.mailDelivery.count({ where: { dedupeKey: { startsWith: 'notice:' } } });
    const preview = await notices.preview(SLUG_A, 'Wartung am Sonntag', 'Hallo,\n\nam Sonntag gibt es eine Wartung.');
    expect(preview.count).toBe(ALLOWED.length);
    expect(preview.text).toContain('am Sonntag gibt es eine Wartung.');
    expect(preview.text).toContain('Du bekommst diese Mitteilung, weil deine Organisation Alpha nutzt.');
    expect(preview.html).toContain('Alpha');
    expect(preview.html).not.toContain('Beta');
    for (const forbidden of [/unsubscribe/i, /abmeld/i, /abbestell/i]) {
      expect(preview.html).not.toMatch(forbidden);
      expect(preview.text).not.toMatch(forbidden);
    }
    expect(mailbox).toEqual([]);
    expect(await prisma.mailDelivery.count({ where: { dedupeKey: { startsWith: 'notice:' } } })).toBe(before);
  });

  it('Vorschau und Einstellen einer unbekannten App: abgewiesen, nichts angelegt', async () => {
    await expect(notices.preview('gibt-es-nicht', 'S', 'T')).rejects.toMatchObject({ status: 404 });
    await expect(notices.enqueue('gibt-es-nicht', 'S', 'T', ACTOR, SOURCE)).rejects.toMatchObject({ status: 404 });
  });
});

describe('Versand einer Mitteilung', () => {
  it('geht nur an die Empfänger der gewählten App, im Design der App, ohne Abmeldelink, mit Nachweis und Audit', async () => {
    const result = await notices.enqueue(SLUG_A, 'Wartung am Sonntag', 'Hallo,\n\nam Sonntag gibt es eine Wartung.', ACTOR, SOURCE);
    expect(result).toEqual({ enqueued: ALLOWED.length, alreadyEnqueued: false });
    // Eingestellt, noch nicht verschickt.
    expect(mailbox).toEqual([]);

    const run = await queue.executeSendRun(50, 0);
    expect(run).toMatchObject({ considered: ALLOWED.length, sent: ALLOWED.length, failed: 0, retry: 0 });

    // Genau diese Adressen, nicht eine mehr.
    expect(mailbox.map((m) => m['to']).sort()).toEqual(ALLOWED);
    for (const message of mailbox) {
      expect(message['from']).toEqual({ name: 'Alpha Team', address: 'noreply@example.com' });
      expect(message['subject']).toBe('Wartung am Sonntag');
      const text = String(message['text']);
      const html = String(message['html']);
      expect(text).toContain('Du bekommst diese Mitteilung, weil deine Organisation Alpha nutzt.');
      expect(html).toContain('Alpha');
      expect(html).not.toContain('Beta');
      for (const forbidden of [/unsubscribe/i, /abmeld/i, /abbestell/i]) {
        expect(text).not.toMatch(forbidden);
        expect(html).not.toMatch(forbidden);
      }
      // Servicemitteilung: auch kein List-Unsubscribe-Kopf.
      expect(JSON.stringify(message['headers'] ?? {})).not.toMatch(/unsubscribe/i);
    }

    // Mail-Protokoll: eine gesendete Zeile je Organisation, als Servicemail (nicht werblich), mit App und Wortlaut.
    // `subject` ist verschlüsselt und nicht abfragbar: im Speicher filtern.
    const rows = (await prisma.mailDelivery.findMany({ where: { dedupeKey: { startsWith: 'notice:' }, appId: (await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } })).id } })).filter(
      (row) => row.subject === 'Wartung am Sonntag',
    );
    expect(rows).toHaveLength(ALLOWED.length);
    for (const row of rows) {
      expect(row).toMatchObject({ channel: 'transactional', deliveryStatus: 'sent' });
      expect(row.appId).not.toBeNull();
      expect(row.contentSnapshot).toContain('am Sonntag gibt es eine Wartung.');
    }
    // Audit: Einstellen (mit Zahl) und je Mail der Versand.
    const queued = await prisma.auditLog.findFirstOrThrow({ where: { action: AUDIT_ACTION.broadcastEnqueued }, orderBy: { timestamp: 'desc' } });
    expect(queued.afterValue).toMatchObject({ app: SLUG_A, recipients: ALLOWED.length, subject: 'Wartung am Sonntag' });
    expect(await prisma.auditLog.count({ where: { action: AUDIT_ACTION.broadcastSent, objectId: { in: rows.map((r) => r.id) } } })).toBe(ALLOWED.length);

    // Ein zweiter Lauf findet nichts mehr.
    expect(await queue.executeSendRun(50, 0)).toMatchObject({ considered: 0, sent: 0 });
    expect(mailbox).toHaveLength(ALLOWED.length);
  });

  it('ohne Empfänger wird nichts eingestellt', async () => {
    const app = `${PREFIX}-leer`;
    await ensureApp(app);
    BRANDS[app] = { product: { name: 'Leer' }, mail: noAppBrand('Leer') };
    try {
      await expect(notices.enqueue(app, 'S', 'T', ACTOR, SOURCE)).rejects.toBeInstanceOf(NoRecipientError);
    } finally {
      delete BRANDS[app];
      await prisma.priceTier.deleteMany({ where: { app: { slug: app } } });
      await prisma.priceList.deleteMany({ where: { app: { slug: app } } });
      await prisma.app.deleteMany({ where: { slug: app } });
    }
  });

  it('ein Fehler beim Versand wird wiederholt und endet nach den erlaubten Versuchen als fehlgeschlagen, mit Audit', async () => {
    const company = await subscribe('retry', SLUG_B, 'trial');
    await notices.enqueue(SLUG_B, 'Wiederholung', 'Text', ACTOR, SOURCE);
    const rowOf = () => prisma.mailDelivery.findFirstOrThrow({ where: { companyId: company.id } });
    const everythingFails = () => {
      failures = Array.from({ length: 10 }, () => () => new Error('Postausgang nicht erreichbar'));
    };

    everythingFails();
    await queue.executeSendRun(50, 0);
    expect(await rowOf()).toMatchObject({ deliveryStatus: 'queued', errorCount: 1 });

    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      // Die Wartezeit der Wiederholung überspringen.
      await prisma.mailDelivery.updateMany({ where: { companyId: company.id }, data: { nextAttemptFrom: null } });
      everythingFails();
      await queue.executeSendRun(50, 0);
    }
    const final = await rowOf();
    expect(final).toMatchObject({ deliveryStatus: 'failed', errorCount: MAX_ATTEMPTS });
    expect(await prisma.auditLog.count({ where: { action: AUDIT_ACTION.broadcastSendError, objectId: final.id } })).toBe(MAX_ATTEMPTS);
    // Gescheitertes steht nicht im Postausgang, und es gibt keine Verlaufsnotiz „versendet".
    expect(mailbox.filter((m) => m['to'] === ADDRESS('retry'))).toEqual([]);
  });
});

describe('Prüfung unmittelbar vor dem Versand', () => {
  it('überspringt und protokolliert, wer zwischen Einstellen und Versand aus dem Kreis fällt; die übrigen bekommen die Mail', async () => {
    const slug = `${PREFIX}-c`;
    await ensureApp(slug);
    BRANDS[slug] = { product: { name: 'Gamma' }, mail: noAppBrand('Gamma Team') };
    try {
      const stays = await subscribe('stays', slug, 'paying');
      const ended = await subscribe('late-ended', slug, 'paying');
      const moved = await subscribe('late-moved', slug, 'trial');
      const unconfirmed = await subscribe('late-unconfirmed', slug, 'trial');
      expect(await notices.enqueue(slug, 'Spätprüfung', 'Text', ACTOR, SOURCE)).toEqual({ enqueued: 4, alreadyEnqueued: false });

      await prisma.subscription.updateMany({ where: { companyId: ended.id }, data: { phase: 'ended' } });
      await prisma.company.update({ where: { id: moved.id }, data: { contactEmail: ADDRESS('late-moved-neu') } });
      await prisma.subscription.updateMany({ where: { companyId: unconfirmed.id }, data: { registrationKind: 'trial', confirmedAt: null } });

      expect(await queue.executeSendRun(50, 0)).toMatchObject({ considered: 4, sent: 1, skipped: 3, failed: 0 });
      expect(mailbox.map((m) => m['to'])).toEqual([ADDRESS('stays')]);

      for (const company of [ended, moved, unconfirmed]) {
        const row = await prisma.mailDelivery.findFirstOrThrow({ where: { companyId: company.id } });
        expect(row.deliveryStatus).toBe('rejected');
        expect(await prisma.auditLog.count({ where: { action: AUDIT_ACTION.broadcastSkipped, objectId: row.id } })).toBe(1);
      }
      expect((await prisma.mailDelivery.findFirstOrThrow({ where: { companyId: stays.id } })).deliveryStatus).toBe('sent');
    } finally {
      delete BRANDS[slug];
    }
  });
});

describe('Idempotenz beim Einstellen', () => {
  it('derselbe Versandschlüssel stellt nie zweimal ein: jede Organisation bekommt genau eine Mail', async () => {
    const slug = `${PREFIX}-d`;
    await ensureApp(slug);
    BRANDS[slug] = { product: { name: 'Delta' }, mail: noAppBrand('Delta Team') };
    try {
      await subscribe('idem-1', slug, 'paying');
      await subscribe('idem-2', slug, 'trial');
      const key = randomUUID();
      const results = await Promise.all([
        notices.enqueue(slug, 'Doppelt', 'Text', ACTOR, SOURCE, key),
        notices.enqueue(slug, 'Doppelt', 'Text', ACTOR, SOURCE, key),
      ]);
      expect(results.filter((r) => !r.alreadyEnqueued)).toHaveLength(1);
      expect(await notices.enqueue(slug, 'Doppelt', 'Text', ACTOR, SOURCE, key)).toEqual({ enqueued: 2, alreadyEnqueued: true });

      expect(await prisma.mailDelivery.count({ where: { dedupeKey: { startsWith: `notice:${key}:` } } })).toBe(2);
      expect(await queue.executeSendRun(50, 0)).toMatchObject({ sent: 2 });
      expect(mailbox.map((m) => m['to']).sort()).toEqual([ADDRESS('idem-1'), ADDRESS('idem-2')]);
      const logged = await prisma.auditLog.findMany({ where: { action: AUDIT_ACTION.broadcastEnqueued }, select: { afterValue: true } });
      expect(logged.filter((entry) => (entry.afterValue as { subject?: string }).subject === 'Doppelt')).toHaveLength(1);
    } finally {
      delete BRANDS[slug];
    }
  });
});

describe('Eine Vorschau, ein Versand (über den Endpunkt)', () => {
  it('zweimal derselbe Token ergibt eine Mail je Organisation; eine neue Vorschau einen neuen Versand', async () => {
    const slug = `${PREFIX}-e`;
    await ensureApp(slug);
    BRANDS[slug] = { product: { name: 'Epsilon' }, mail: noAppBrand('Epsilon Team') };
    try {
      await subscribe('once-1', slug, 'paying');
      await subscribe('once-2', slug, 'paying');
      const controller = new BroadcastSendController(notices);
      // Eine echte Person: der Audit-Eintrag verweist auf sie.
      const admin = await prisma.user.create({ data: { name: 'Prüfer', username: `${PREFIX}-admin`, email: `${PREFIX}-admin@example.com` } });
      const user = { id: admin.id, username: admin.username } as never;
      const req = { ip: null, headers: {} } as never;
      const content = { appSlug: slug, subject: 'Einmal', text: 'Text', userId: admin.id };
      const token = signPreview(content);

      const first = await controller.send({ appSlug: slug, subject: 'Einmal', text: 'Text', previewToken: token }, user, req);
      const again = await controller.send({ appSlug: slug, subject: 'Einmal', text: 'Text', previewToken: token }, user, req);
      expect(first).toEqual({ enqueued: 2, alreadyEnqueued: false });
      expect(again).toEqual({ enqueued: 2, alreadyEnqueued: true });
      expect(await queue.executeSendRun(50, 0)).toMatchObject({ sent: 2 });
      expect(mailbox).toHaveLength(2);

      // Bewusst noch einmal: neue Vorschau, neues Token, neuer Versand.
      const fresh = signPreview(content, Date.now() + 1000);
      expect(await controller.send({ appSlug: slug, subject: 'Einmal', text: 'Text', previewToken: fresh }, user, req)).toEqual({ enqueued: 2, alreadyEnqueued: false });
    } finally {
      delete BRANDS[slug];
    }
  });
});

describe('Gesperrter Tresor', () => {
  it('der Versandlauf tut nichts, solange der Tresor gesperrt ist; die Zeilen bleiben in der Warteschlange', async () => {
    const company = await subscribe('gesperrt', SLUG_B, 'trial');
    await notices.enqueue(SLUG_B, 'Gesperrt', 'Text', ACTOR, SOURCE);
    const locked = new QueueService(prisma, audit, config, mail, notices, { isReady: () => false } as never);
    expect(await locked.executeSendRun(50, 0)).toEqual({ considered: 0, sent: 0, retry: 0, failed: 0, skipped: 0, cleanedUp: 0 });
    await locked.minutelyRun();
    expect(mailbox).toEqual([]);
    expect(await prisma.mailDelivery.findFirstOrThrow({ where: { companyId: company.id } })).toMatchObject({ deliveryStatus: 'queued', errorCount: 0 });
    // Entsperrt geht sie hinaus.
    expect((await queue.executeSendRun(50, 0)).sent).toBeGreaterThanOrEqual(1);
  });

  it('scheitert das Lesen mitten im Lauf, wird die Zeile wieder auf „queued“ gesetzt', async () => {
    const company = await subscribe('lesefehler', SLUG_B, 'trial');
    await notices.enqueue(SLUG_B, 'Lesefehler', 'Text', ACTOR, SOURCE);
    const row = await prisma.mailDelivery.findFirstOrThrow({ where: { companyId: company.id } });
    const spy = jest.spyOn(notices, 'stillRecipient').mockRejectedValueOnce(new Error('Tresor gesperrt'));
    try {
      expect(await queue.sendOne(row.id)).toBe('nothing');
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.mailDelivery.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deliveryStatus: 'queued' });
    expect(mailbox).toEqual([]);
    // Aufräumen: sonst ginge die Zeile im nächsten Lauf eines späteren Tests hinaus.
    await prisma.mailDelivery.deleteMany({ where: { id: row.id } });
  });
});
