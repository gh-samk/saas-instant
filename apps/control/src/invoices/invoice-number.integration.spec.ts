import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import * as nodemailer from 'nodemailer';
import { datePlusDays } from '@saas-instant/shared';
import { AuditService } from '../audit/audit.service';
import { MailService } from '../mail/mail.service';
import type { ManifestService } from '../manifest/manifest.service';
import { AppSettingsUpdateDto } from '../settings/dto/app-settings.dto';
import { AppSettingsService } from '../settings/app-settings.service';
import { TASKS_KINDS } from '../tasks/tasks.types';
import {
  cleanUp,
  createCompany,
  disconnect,
  ensureApp,
  newPrefix,
  prisma,
} from '../test-support/company-provisioning';
import { truncateAuditLog, truncateInvoices } from '../test-support/gobd-cleanup';
import { InvoiceDocumentService } from './document.service';
import { IssuerConfigService } from './document/issuer.config';
import { createHtml } from './document/layout-html';
import { documentIssuerFrom } from './document/issuer-mapping';
import { ISSUER_PRESETS } from './document/issuer.config';
import {
  InvoiceIssuerPlaceholderError,
  InvoicePrefixLockedError,
  InvoicePrefixMissingError,
  InvoicePrefixTakenError,
  InvoiceWithoutRecipientAddressError,
} from './invoice.errors';
import { InvoiceService } from './invoice.service';
import { assignNextNumber, formatNumber, splitNumber } from './number-sequence';
import { PricingConfigService } from './pricing.config';
import { InvoiceSendService } from './send.service';

/**
 * Stufe 6 gegen echtes Postgres: Nummernkreis je App und Jahr, Kürzel (Format, Sperre, Eindeutigkeit), Aussteller-Design
 * in Mail und PDF, Zahlungserinnerung an die richtige Adresse, und die Migration.
 */

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
const createTransport = nodemailer.createTransport as unknown as jest.Mock;

jest.setTimeout(120_000);

const PREFIX = newPrefix('nummer');
const SOURCE = { ip: '203.0.113.9', userAgent: 'Jest-Integration' };
const actor = { userId: null, name: 'sam' };
const user = { id: '', username: PREFIX };
const SLUG_A = `${PREFIX}-a`;
const SLUG_B = `${PREFIX}-b`;
const SLUG_C = `${PREFIX}-c`;
const SLUG_D = `${PREFIX}-d`;
const YEAR = 2091;

const ISSUER_ENV: Record<string, string> = {
  CONTROL_INVOICE_ISSUER: 'Testhaus Software GmbH & Co. KG',
  CONTROL_INVOICE_STREET: 'Werkstattweg 7',
  CONTROL_INVOICE_POSTAL_CODE: '36037',
  CONTROL_INVOICE_CITY: 'Fulda',
  CONTROL_INVOICE_SEAT: 'Fulda',
  CONTROL_INVOICE_USTIDNR: 'DE811569869',
  CONTROL_INVOICE_COMMERCIAL_REGISTER_A: 'HRA 12345',
  CONTROL_INVOICE_REGISTER_COURT: 'Amtsgericht Fulda',
  CONTROL_INVOICE_GENERAL_PARTNER: 'Testhaus Verwaltungs GmbH',
  CONTROL_INVOICE_GENERAL_PARTNER_SEAT: 'Fulda',
  CONTROL_INVOICE_GENERAL_PARTNER_GERICHT: 'Amtsgericht Fulda',
  CONTROL_INVOICE_COMMERCIAL_REGISTER_B: 'HRB 54321',
  CONTROL_INVOICE_MANAGING_DIRECTOR: 'Erika Beispiel',
  CONTROL_INVOICE_CONTACT_NAME: 'Rechnungsstelle Testhaus',
  CONTROL_INVOICE_PHONE: '+49 661 000000',
  CONTROL_INVOICE_EMAIL: 'rechnung@testhaus.example.com',
  CONTROL_INVOICE_BANK: 'Testbank Fulda',
  CONTROL_INVOICE_IBAN: 'DE89370400440532013000',
  CONTROL_INVOICE_BIC: 'COBADEFFXXX',
  CONTROL_INVOICE_DATE_RETROACTIVE_DAYS: '40000',
  CONTROL_INVOICE_DATE_AHEAD_DAYS: '40000',
};
const env = (values: Record<string, string>) => ({ get: (name: string) => values[name] }) as unknown as ConfigService;

const audit = new AuditService(prisma);
const prices = new PricingConfigService(undefined, prisma);
const issuer = new IssuerConfigService(env(ISSUER_ENV));
const service = new InvoiceService(prisma, audit, prices, issuer, env(ISSUER_ENV));
const settings = new AppSettingsService(prisma, audit);

/** Die Marke der App darf in einer Rechnungsmail NIE auftauchen: eine auffällige, ausgedachte Marke. */
const APP_BRAND = {
  product: { name: 'Markenname-der-App' },
  mail: {
    senderName: 'Absender-der-App',
    accentColor: '#ff0066',
    websiteUrl: 'https://marke.example.com',
    legalLinks: [{ text: 'Marken-Impressum', url: 'https://marke.example.com/impressum' }],
    footer: 'Fußzeile-der-App',
    imprint: null,
  },
};
const manifest = { app: () => APP_BRAND, icon: () => undefined } as unknown as ManifestService;
const mailService = new MailService(
  {
    get: (name: string, fallback?: string) =>
      ({ SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_TLS_ERZWINGEN: '0' })[name] ?? fallback,
  } as unknown as ConfigService,
  manifest,
);
const mailbox: Record<string, unknown>[] = [];

let appA: { id: string };
let appB: { id: string };
let appC: { id: string };

beforeAll(async () => {
  createTransport.mockReturnValue({
    sendMail: async (message: Record<string, unknown>) => {
      mailbox.push(message);
      return {};
    },
  });
  user.id = (
    await prisma.user.create({ data: { name: 'Nummer-Test', username: PREFIX, email: `${PREFIX}@example.com` } })
  ).id;
  appA = await ensureApp(SLUG_A, 'NMA');
  appB = await ensureApp(SLUG_B, 'NMB');
  // App C hat KEIN Kürzel.
  appC = await ensureApp(SLUG_C, null);
  await ensureApp(SLUG_D, null);
  await prices.onModuleInit();
});

afterAll(async () => {
  await truncateAuditLog(prisma);
  await cleanUp(PREFIX);
  await truncateInvoices(prisma);
  await prisma.subscription.deleteMany({ where: { app: { slug: { in: [SLUG_A, SLUG_B, SLUG_C, SLUG_D] } } } });
  await prisma.priceTier.deleteMany({ where: { app: { slug: { in: [SLUG_A, SLUG_B, SLUG_C, SLUG_D] } } } });
  await prisma.priceList.deleteMany({ where: { app: { slug: { in: [SLUG_A, SLUG_B, SLUG_C, SLUG_D] } } } });
  await prisma.app.deleteMany({ where: { slug: { in: [SLUG_A, SLUG_B, SLUG_C, SLUG_D] } } });
  await prisma.user.deleteMany({ where: { username: PREFIX } });
  await disconnect();
});

/** Organisation mit Anschrift und einem Abo an der gewählten App. */
async function subscriber(
  label: string,
  appId: string,
  company: { contactEmail?: string | null; billingEmail?: string | null } = {},
) {
  const created = await createCompany(PREFIX, {
    street: 'Ziegelgasse',
    houseNumber: '14',
    postalCode: '99423',
    city: 'Weimar',
    country: 'DE',
    contactEmail: `${label}@example.com`,
    ...company,
  });
  const subscription = await prisma.subscription.create({
    data: { companyId: created.id, appId, phase: 'paying' },
    select: { id: true },
  });
  return { companyId: created.id, subscriptionId: subscription.id };
}

async function draftFor(subscriptionId: string, year = YEAR) {
  const invoiceDate = `${year}-03-01`;
  return service.draftCreate(
    subscriptionId,
    {
      invoiceDate,
      servicePeriodFrom: invoiceDate,
      servicePeriodUntil: datePlusDays(invoiceDate, 30),
      lines: [{ label: 'Abo', quantity: 1, unitPriceNetCent: 1000, taxRate: 19 }],
    },
    actor,
    SOURCE,
  );
}

describe('Nummernkreis je App und Jahr', () => {
  it('vergibt bei ZEHN gleichzeitigen Festschreibungen 0001 bis 0010, ohne Lücke und ohne Doppelnummer', async () => {
    const { subscriptionId } = await subscriber('parallel', appA.id);
    const drafts = await Promise.all(Array.from({ length: 10 }, () => draftFor(subscriptionId)));
    const results = await Promise.allSettled(drafts.map((d) => service.finalize(d.id, actor, SOURCE)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const numbers = results
      .flatMap((r) => (r.status === 'fulfilled' ? [r.value.invoiceNumber!] : []))
      .sort();
    expect(numbers).toEqual(Array.from({ length: 10 }, (_, i) => formatNumber('NMA', YEAR, i + 1)));
  });

  it('zählt je App und je Jahr getrennt', async () => {
    const a = await subscriber('kreise-a', appA.id);
    const b = await subscriber('kreise-b', appB.id);
    const number = async (subscriptionId: string, year: number) =>
      (await service.finalize((await draftFor(subscriptionId, year)).id, actor, SOURCE)).invoiceNumber;

    // App B beginnt bei 1, unabhängig vom Stand von App A.
    expect(await number(b.subscriptionId, YEAR)).toBe('NMB-2091-0001');
    expect(await number(a.subscriptionId, YEAR)).toBe('NMA-2091-0011');
    // Das neue Jahr beginnt wieder bei 1.
    expect(await number(a.subscriptionId, YEAR + 1)).toBe('NMA-2092-0001');
    expect(await number(b.subscriptionId, YEAR)).toBe('NMB-2091-0002');
    expect(splitNumber('NMB-2091-0002')).toEqual({ prefix: 'NMB', year: YEAR, running: 2 });
  });

  it('verbraucht bei einem abgebrochenen Festschreiben keine Nummer (anders als eine Postgres-Sequenz)', async () => {
    const { subscriptionId } = await subscriber('rollback', appB.id);
    await expect(
      prisma.$transaction(
        async (tx) => {
          expect(await assignNextNumber(tx, appB.id, YEAR + 2)).toBe('NMB-2093-0001');
          throw new Error('Abbruch nach der Vergabe');
        },
        { isolationLevel: 'ReadCommitted' },
      ),
    ).rejects.toThrow('Abbruch nach der Vergabe');
    // Die abgebrochene Nummer ist wieder frei.
    const done = await service.finalize((await draftFor(subscriptionId, YEAR + 2)).id, actor, SOURCE);
    expect(done.invoiceNumber).toBe('NMB-2093-0001');
  });
});

describe('Kürzel', () => {
  const errors = async (body: object) =>
    (await validate(plainToInstance(AppSettingsUpdateDto, body))).map((e) => e.property);

  it('verlangt 2 bis 6 Zeichen aus A–Z und 0–9', async () => {
    for (const bad of ['A', 'ABCDEFG', 'ter', 'TE-R', 'TÄR', 'T R']) {
      expect(await errors({ invoicePrefix: bad })).toContain('invoicePrefix');
    }
    for (const good of ['TE', 'TER', 'A1B2C3', '42']) {
      expect(await errors({ invoicePrefix: good })).toEqual([]);
    }
  });

  it('ist über alle Apps eindeutig', async () => {
    await expect(settings.update(SLUG_C, { invoicePrefix: 'NMA' }, user, SOURCE)).rejects.toBeInstanceOf(
      InvoicePrefixTakenError,
    );
  });

  it('lässt sich ohne Rechnung setzen und ändern, danach nicht mehr (gesperrt nach der ersten Rechnung)', async () => {
    const set = await settings.update(SLUG_D, { invoicePrefix: 'NMD' }, user, SOURCE);
    expect(set).toMatchObject({ invoicePrefix: 'NMD', invoicePrefixLocked: false });
    expect(await settings.update(SLUG_D, { invoicePrefix: 'NME' }, user, SOURCE)).toMatchObject({ invoicePrefix: 'NME' });

    const { subscriptionId } = await subscriber('sperre', (await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_D } })).id);
    await service.finalize((await draftFor(subscriptionId)).id, actor, SOURCE);

    await expect(settings.update(SLUG_D, { invoicePrefix: 'NMF' }, user, SOURCE)).rejects.toBeInstanceOf(
      InvoicePrefixLockedError,
    );
    expect((await settings.list()).find((a) => a.slug === SLUG_D)).toMatchObject({
      invoicePrefix: 'NME',
      invoicePrefixLocked: true,
    });
    // Das Kürzel gleich zu lassen ist keine Änderung und darf nicht scheitern.
    await expect(settings.update(SLUG_D, { invoicePrefix: 'NME' }, user, SOURCE)).resolves.toMatchObject({
      invoicePrefix: 'NME',
    });
  });

  it('die Datenbank selbst lehnt ein falsches Format ab', async () => {
    await expect(
      prisma.$executeRawUnsafe(`UPDATE "App" SET "invoicePrefix" = 'klein' WHERE "id" = $1`, appC.id),
    ).rejects.toBeDefined();
  });
});

describe('Ohne Kürzel und ohne Aussteller entsteht keine Rechnung', () => {
  it('lehnt Entwurf und Festschreiben einer App ohne Kürzel ab', async () => {
    const { subscriptionId } = await subscriber('ohne-kuerzel', appC.id);
    await expect(draftFor(subscriptionId)).rejects.toBeInstanceOf(InvoicePrefixMissingError);
    expect(await prisma.invoice.count({ where: { subscriptionId } })).toBe(0);
  });

  it('meldet die App ohne Kürzel als Aufgabe unter „Heute"', async () => {
    expect(TASKS_KINDS).toEqual(expect.arrayContaining(['invoice_prefix_missing', 'issuer_missing']));
    const { invoicePrefixMissing } = await import('../tasks/sources/invoice-prefix-missing.source');
    // Auch ein pausiertes Abo bekommt Rechnungen und löst die Aufgabe aus.
    const { subscriptionId: paused } = await subscriber('aufgabe', appC.id);
    await prisma.subscription.update({ where: { id: paused }, data: { phase: 'paused' } });
    const result = await invoicePrefixMissing.collect({ prisma, limit: 100 } as never);
    expect(result.tasks.map((t) => t.action.target)).toContain(`/settings/apps/${SLUG_C}?tab=invoices`);
    expect(result.tasks.find((t) => t.appSlug === SLUG_C)).toMatchObject({ kind: 'invoice_prefix_missing', urgency: expect.any(String) });
  });

  it('lehnt das Festschreiben ohne verwendbares Ausstellerprofil ab und vergibt keine Nummer', async () => {
    const { subscriptionId } = await subscriber('ohne-aussteller', appA.id);
    const created = await draftFor(subscriptionId);
    const withoutIssuer = new InvoiceService(prisma, audit, prices, new IssuerConfigService(env({})), env({}));
    await expect(withoutIssuer.finalize(created.id, actor, SOURCE)).rejects.toBeInstanceOf(
      InvoiceIssuerPlaceholderError,
    );
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).invoiceNumber).toBeNull();
  });
});

describe('Mail und PDF im Design des Ausstellers', () => {
  const documents = {
    getOrCreate: async () => ({ filename: 'rechnung.pdf', pdf: Buffer.from('%PDF-1.7 Schein') }),
  } as unknown as InvoiceDocumentService;
  const sender = (usable = issuer) => new InvoiceSendService(prisma, audit, mailService, documents, service, usable);

  /** Eine festgeschriebene, längst fällige Rechnung. */
  async function overdue(label: string, company: { contactEmail?: string | null; billingEmail?: string | null }) {
    const { subscriptionId, companyId } = await subscriber(label, appA.id, company);
    const finalized = await service.finalize((await draftFor(subscriptionId, 2020)).id, actor, SOURCE);
    return { id: finalized.id, number: finalized.invoiceNumber!, companyId };
  }

  beforeEach(() => {
    mailbox.length = 0;
  });

  it('die Rechnungsmail trägt Aussteller und App, aber nicht die Marke der App', async () => {
    const invoice = await overdue('mail', { contactEmail: 'kunde@example.com', billingEmail: null });
    await sender().send(invoice.id, actor, SOURCE);
    const mail = mailbox[0]!;
    const html = String(mail['html']);
    const text = String(mail['text']);
    expect(mail['to']).toBe('kunde@example.com');
    expect(String(mail['subject'])).toContain(invoice.number);
    expect(String(mail['subject'])).toContain(SLUG_A);
    expect(JSON.stringify(mail['from'])).toContain('Testhaus Software GmbH');
    expect(html).toContain('Testhaus Software GmbH');
    expect(html).toContain('Werkstattweg 7');
    expect(text).toContain(SLUG_A);
    for (const brand of ['Markenname-der-App', 'Absender-der-App', 'marke.example.com', '#ff0066', 'Fußzeile-der-App']) {
      expect(html).not.toContain(brand);
      expect(text).not.toContain(brand);
      expect(JSON.stringify(mail['from'])).not.toContain(brand);
    }
  });

  it('die Zahlungserinnerung nennt Rechnungsnummer und App und kommt im Design des Ausstellers', async () => {
    const invoice = await overdue('erinnerung', { contactEmail: 'kontakt@example.com', billingEmail: 'buchhaltung@example.com' });
    await sender().remind(invoice.id, actor, SOURCE);
    const mail = mailbox[0]!;
    expect(mail['to']).toBe('buchhaltung@example.com');
    expect(String(mail['subject'])).toContain(invoice.number);
    expect(String(mail['subject'])).toContain(SLUG_A);
    expect(String(mail['html'])).toContain('Testhaus Software GmbH');
    expect(String(mail['html'])).not.toContain('Markenname-der-App');
  });

  it('geht ohne Rechnungs-E-Mail an die bestätigte Kontaktadresse, nie an eine unbestätigte neue', async () => {
    const invoice = await overdue('bestaetigt', { contactEmail: 'bestaetigt@example.com', billingEmail: null });
    await prisma.emailConfirmation.create({
      data: {
        kind: 'contact_change',
        companyId: invoice.companyId,
        appId: appA.id,
        tokenHash: `${PREFIX}-hash`,
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        newEmail: 'unbestaetigt@example.com',
      },
    });
    await sender().remind(invoice.id, actor, SOURCE);
    expect(mailbox.map((m) => m['to'])).toEqual(['bestaetigt@example.com']);
  });

  it('geht an die Adresse aus dem Beleg-Schnappschuss, auch wenn sich die Adresse der Organisation danach ändert', async () => {
    const invoice = await overdue('schnappschuss', { contactEmail: 'damals@example.com', billingEmail: null });
    await prisma.company.update({ where: { id: invoice.companyId }, data: { contactEmail: 'heute@example.com', billingEmail: 'neu@example.com' } });
    await sender().remind(invoice.id, actor, SOURCE);
    expect(mailbox.map((m) => m['to'])).toEqual(['damals@example.com']);
  });

  it('schreibt ohne Rechnungs-E-Mail und ohne bestätigte Kontaktadresse nichts fest und vergibt keine Nummer', async () => {
    const { subscriptionId } = await subscriber('ohne-adresse', appA.id, { contactEmail: null, billingEmail: null });
    const created = await draftFor(subscriptionId, 2020);
    await expect(service.finalize(created.id, actor, SOURCE)).rejects.toMatchObject({
      errorCode: 'invoice_incomplete',
      errorDetail: { missingDetails: [expect.stringContaining('E-Mail-Adresse')] },
    });
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).invoiceNumber).toBeNull();
  });

  it('schickt ohne verwendbares Ausstellerprofil nichts', async () => {
    const invoice = await overdue('ohne-profil', { contactEmail: 'profil@example.com', billingEmail: null });
    const placeholder = new IssuerConfigService(env({}));
    await expect(sender(placeholder).send(invoice.id, actor, SOURCE)).rejects.toBeInstanceOf(
      InvoiceIssuerPlaceholderError,
    );
    await expect(sender(placeholder).remind(invoice.id, actor, SOURCE)).rejects.toBeInstanceOf(
      InvoiceIssuerPlaceholderError,
    );
    expect(mailbox).toEqual([]);
  });

  it('das PDF trägt Aussteller und App-Namen, aber keine App-Marke', () => {
    const html = createHtml({
      number: 'NMA-2091-0001',
      appName: 'Termind',
      invoiceDate: '2091-03-01',
      dueAt: '2091-03-15',
      currency: 'EUR',
      servicePeriod: { from: '2091-03-01', until: '2091-03-31' },
      deliveryDate: '2091-03-01',
      orderReference: 'NMA-2091-0001',
      issuer: documentIssuerFrom(ISSUER_PRESETS),
      recipient: { name: 'Kunde', address: { street: 'Weg 1', postalCode: '12345', city: 'Ort', country: 'DE' } },
      lines: [
        { row: '1', label: 'Abo', quantity: 1, unit: 'MON', unitPriceCent: 1000, netCent: 1000, taxCategory: 'S', taxRate: 19 },
      ],
      taxBreakdown: [{ category: 'S', record: 19, basisCent: 1000, taxCent: 190 }],
      sumNetCent: 1000,
      sumTaxCent: 190,
      sumGrossCent: 1190,
      prepaidCent: 0,
      paymentAmountCent: 1190,
      paymentTerm: 'Zahlbar ohne Abzug.',
      hint: '',
    });
    expect(html).toContain('Termind');
    expect(html).toContain('NMA-2091-0001');
    expect(html).toContain(ISSUER_PRESETS.name.split(' ')[0]!);
  });
});

describe('App-Name im Beleg-Schnappschuss (GoBD)', () => {
  it('eine Umbenennung der App nach dem Festschreiben ändert weder PDF noch Mail noch Prüfsumme', async () => {
    const { subscriptionId } = await subscriber('umbenennung', appA.id);
    const finalized = await service.finalize((await draftFor(subscriptionId, 2019)).id, actor, SOURCE);
    await prisma.app.update({ where: { id: appA.id }, data: { name: 'Neuer-App-Name' } });
    try {
      const calls: string[] = [];
      const renderer = {
        isConfigured: () => true,
        create: async (html: string) => {
          calls.push(html);
          return Buffer.from('%PDF-1.7 Schein');
        },
      } as unknown as ConstructorParameters<typeof InvoiceDocumentService>[3];
      const documents = new InvoiceDocumentService(prisma, audit, issuer, renderer);
      await documents.getOrCreate(finalized.id, actor, SOURCE);
      expect(calls[0]).toContain(SLUG_A);
      expect(calls[0]).not.toContain('Neuer-App-Name');
      const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: finalized.id }, select: { pdfSha256: true } });
      await documents.getOrCreate(finalized.id, actor, SOURCE);
      expect(calls).toHaveLength(1);
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: finalized.id }, select: { pdfSha256: true } })).pdfSha256).toBe(
        stored.pdfSha256,
      );

      await prisma.company.update({ where: { id: (await prisma.invoice.findUniqueOrThrow({ where: { id: finalized.id } })).companyId }, data: { contactEmail: 'rename@example.com' } });
      mailbox.length = 0;
      await new InvoiceSendService(prisma, audit, mailService, documents, service, issuer).send(finalized.id, actor, SOURCE);
      expect(String(mailbox[0]!['subject'])).toContain(SLUG_A);
      expect(String(mailbox[0]!['subject'])).not.toContain('Neuer-App-Name');
    } finally {
      await prisma.app.update({ where: { id: appA.id }, data: { name: SLUG_A } });
    }
  });
});

describe('Abo-Phase, fremde App, Storno, Trigger', () => {
  it('Rechnungen gibt es nur für zahlende, pausierte und beendete Abos (Anlegen und Festschreiben)', async () => {
    const { subscriptionId } = await subscriber('phase', appA.id);
    for (const phase of ['inquiry', 'demo', 'trial', 'exempt'] as const) {
      await prisma.subscription.update({ where: { id: subscriptionId }, data: { phase } });
      await expect(draftFor(subscriptionId)).rejects.toMatchObject({ errorCode: 'subscription_not_billable', status: 422 });
    }
    // Ein Entwurf, dessen Abo danach befreit wird, lässt sich nicht festschreiben und verbraucht keine Nummer.
    await prisma.subscription.update({ where: { id: subscriptionId }, data: { phase: 'paying' } });
    const created = await draftFor(subscriptionId);
    await prisma.subscription.update({ where: { id: subscriptionId }, data: { phase: 'exempt' } });
    await expect(service.finalize(created.id, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'subscription_not_billable' });
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: created.id } })).invoiceNumber).toBeNull();
    // Pausiert und beendet: erlaubt (Schlussrechnung nach dem Ende).
    for (const phase of ['paused', 'ended'] as const) {
      await prisma.subscription.update({ where: { id: subscriptionId }, data: { phase } });
      await expect(service.finalize((await draftFor(subscriptionId)).id, actor, SOURCE)).resolves.toMatchObject({ status: 'finalized' });
    }
  });

  it('weist einen Posten mit der App eines fremden Abos ab', async () => {
    const { subscriptionId } = await subscriber('fremde-app', appA.id);
    await expect(
      service.draftCreate(
        subscriptionId,
        {
          invoiceDate: `${YEAR}-03-01`,
          servicePeriodFrom: `${YEAR}-03-01`,
          servicePeriodUntil: `${YEAR}-03-31`,
          lines: [{ label: 'Fremd', quantity: 1, unitPriceNetCent: 1000, taxRate: 19, appId: appB.id }],
        },
        actor,
        SOURCE,
      ),
    ).rejects.toMatchObject({ errorCode: 'invoice_incomplete' });
  });

  it('storniert im Kreis der App des Originals, bei zwei Apps der Organisation', async () => {
    const { subscriptionId, companyId } = await subscriber('storno-kreis', appA.id);
    const subB = await prisma.subscription.create({ data: { companyId, appId: appB.id, phase: 'paying' }, select: { id: true } });
    const a = await service.finalize((await draftFor(subscriptionId, 2018)).id, actor, SOURCE);
    const b = await service.finalize((await draftFor(subB.id, 2018)).id, actor, SOURCE);
    const year = Number(new Date().toISOString().slice(0, 4));
    const stornoA = await service.cancel(a.id, 'Test', actor, SOURCE);
    const stornoB = await service.cancel(b.id, 'Test', actor, SOURCE);
    expect(stornoA.cancellation.invoiceNumber).toMatch(new RegExp(`^NMA-${year}-\\d{4}$`));
    expect(stornoB.cancellation.invoiceNumber).toMatch(new RegExp(`^NMB-${year}-\\d{4}$`));
    expect(stornoA.cancellation.subscriptionId).toBe(subscriptionId);
    expect(stornoB.cancellation.subscriptionId).toBe(subB.id);
  });

  it('datiert die Stornorechnung nach deutscher Zeit: in der Silvesternacht gilt schon das neue Jahr', async () => {
    const { subscriptionId } = await subscriber('storno-silvester', appB.id);
    const original = await service.finalize((await draftFor(subscriptionId, 2017)).id, actor, SOURCE);
    // 31.12. 23:30 UTC ist in Berlin schon der 1.1. des Folgejahres.
    jest.useFakeTimers({
      now: new Date('2088-12-31T23:30:00Z'),
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'performance', 'hrtime'],
    });
    try {
      const { cancellation } = await service.cancel(original.id, 'Silvester', actor, SOURCE);
      expect(cancellation.invoiceDate).toBe('2089-01-01');
      expect(cancellation.invoiceNumber).toBe('NMB-2089-0001');
    } finally {
      jest.useRealTimers();
    }
  });

  it('subscriptionId lässt sich nach dem Festschreiben nicht mehr ändern (Trigger)', async () => {
    const a = await subscriber('trigger-a', appA.id);
    const other = await subscriber('trigger-b', appA.id);
    const finalized = await service.finalize((await draftFor(a.subscriptionId)).id, actor, SOURCE);
    await expect(
      prisma.$executeRawUnsafe(`UPDATE "Invoice" SET "subscriptionId" = $1 WHERE "id" = $2`, other.subscriptionId, finalized.id),
    ).rejects.toThrow(/GoBD/);
  });

  it('meldet fehlende Firmendaten als Aufgabe, solange es zahlende Abos gibt', async () => {
    const { issuerMissing } = await import('../tasks/sources/issuer-missing.source');
    const { subscriptionId: ended } = await subscriber('aufgabe-firma', appA.id);
    await prisma.subscription.update({ where: { id: ended }, data: { phase: 'ended' } });
    const base = { prisma, limit: 100 } as never;
    expect((await issuerMissing.collect({ prisma, limit: 100, issuerProblem: null } as never)).tasks).toEqual([]);
    const result = await issuerMissing.collect({ ...(base as object), issuerProblem: 'Platzhalter' } as never);
    expect(result.tasks[0]).toMatchObject({ kind: 'issuer_missing' });
    expect(result.total).toBeGreaterThan(0);
  });
});

describe('Migration (leere Datenbank)', () => {
  const sql = readFileSync(
    join(__dirname, '../../prisma/migrations/20261215120000_rechnungen_je_abo/migration.sql'),
    'utf8',
  );

  it('hat das Schema der Stufe 6 angelegt: Kürzel, Zähler, Abo je Rechnung (Pflicht)', async () => {
    const columns = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string; is_nullable: string }[]>(
      `SELECT table_name, column_name, is_nullable FROM information_schema.columns
       WHERE (table_name = 'Invoice' AND column_name = 'subscriptionId')
          OR (table_name = 'App' AND column_name = 'invoicePrefix')
          OR (table_name = 'InvoiceCounter')`,
    );
    const by = (t: string, c: string) => columns.find((x) => x.table_name === t && x.column_name === c);
    expect(by('Invoice', 'subscriptionId')?.is_nullable).toBe('NO');
    expect(by('App', 'invoicePrefix')?.is_nullable).toBe('YES');
    expect(columns.filter((c) => c.table_name === 'InvoiceCounter').map((c) => c.column_name).sort()).toEqual([
      'appId',
      'last',
      'year',
    ]);
  });

  it('bricht mit klarer Meldung ab, wenn es schon Rechnungen gibt (der Schutz ist Teil der Migration)', async () => {
    const guard = /DO \$\$[\s\S]*?\$\$;/.exec(sql)?.[0];
    expect(guard).toBeDefined();
    expect(guard).toContain('Stufe 6 abgebrochen');
    // Auf der leeren Tabelle läuft der Block durch; mit einer Zeile bricht er ab.
    await truncateInvoices(prisma);
    await expect(prisma.$executeRawUnsafe(guard!)).resolves.toBeDefined();
    const { subscriptionId, companyId } = await subscriber('migration', appA.id);
    await draftFor(subscriptionId, 2095);
    expect(companyId).toBeDefined();
    await expect(prisma.$executeRawUnsafe(guard!)).rejects.toThrow(/Stufe 6 abgebrochen/);
  });
});
