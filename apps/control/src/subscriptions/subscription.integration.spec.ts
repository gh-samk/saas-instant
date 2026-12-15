import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { datePlusDays, today, toDate } from '@saas-instant/shared';
import type { AppsService } from '../apps/apps.service';
import { AuditService, AUDIT_ACTION } from '../audit/audit.service';
import { CompanyService } from '../companies/company.service';
import { StatusUnchangedError } from '../companies/company.errors';
import { BillingRunService, periodFitsInterval } from '../invoices/billing-run.service';
import { IssuerConfigService } from '../invoices/document/issuer.config';
import { BillingRunAlreadyDoneError, InvoiceIncompleteError, PriceTierUnknownError } from '../invoices/invoice.errors';
import { InvoiceService } from '../invoices/invoice.service';
import { splitNumber } from '../invoices/number-sequence';
import { PricingConfigService } from '../invoices/pricing.config';
import { PricingService } from '../invoices/pricing.service';
import { ScheduleService } from '../schedule/schedule.service';
import {
  auditFrom,
  cleanUp,
  createCompany,
  disconnect,
  ensureApp,
  newPrefix,
  notesFrom,
  prisma,
  statusFrom,
} from '../test-support/company-provisioning';
import { SubscriptionAmbiguousError, SubscriptionExistsError } from './subscription.errors';
import { SubscriptionAmountDto, TrialExtensionDto } from './dto/subscription.dto';
import { SubscriptionService } from './subscription.service';

/**
 * Abos gegen eine ECHTE Postgres-Datenbank.
 *
 * Der Kern ist der Fall „eine Organisation, zwei Apps": zwei Abos, zwei
 * Instanzen, und der Rechnungslauf macht daraus je zahlendem Abo EINE Rechnung
 * — mit dem Preis der Preisliste der jeweiligen App und aus dem Nummernkreis
 * der App.
 */

jest.setTimeout(120_000);

const PREFIX = newPrefix('abo');
const SOURCE = { ip: '203.0.113.7', userAgent: 'Jest-Integration' };
const actor = { userId: null, name: 'sam' };
/** Jahr weit in der Zukunft: der Nummernkreis läuft je Jahr und gehört sonst allen Suiten. */
const YEAR = 2098;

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
const environment = { get: (name: string) => ISSUER_ENV[name] } as unknown as ConfigService;

const audit = new AuditService(prisma);
const prices = new PricingConfigService(undefined, prisma);
const invoices = new InvoiceService(prisma, audit, prices, new IssuerConfigService(environment), environment);
const billing = new BillingRunService(prisma, invoices, prices);
const pricing = new PricingService(prisma, prices);
const companies = new CompanyService(prisma, audit);
const subscriptions = new SubscriptionService(
  prisma,
  audit,
  { ready: async () => undefined } as unknown as AppsService,
  undefined,
  prices,
);
const schedule = new ScheduleService(prisma, audit, {
  get: (_key: string, fallback?: string) => fallback,
} as unknown as ConfigService);

const SLUG_A = `${PREFIX}-a`;
const SLUG_B = `${PREFIX}-b`;
let appA: { id: string };
let appB: { id: string };

beforeAll(async () => {
  appA = await ensureApp(SLUG_A, 'SBA');
  appB = await ensureApp(SLUG_B, 'SBB');
  // Zweite App: andere Testdauer — Grundlage für die Prüfung „Dauer aus App.trialDays".
  await prisma.app.update({ where: { id: appB.id }, data: { trialDays: 7 } });
  // Die Demo ist nur in App A eingeschaltet (App B: abgeschaltet, siehe „Demo je App“).
  await prisma.app.update({ where: { id: appA.id }, data: { demoEnabled: true } });
  await prices.onModuleInit();
  // Eigene Preise je App: derselbe Stufenschlüssel, anderer Betrag.
  const tier = prices.read(appA.id).tiers[0]!;
  await prisma.priceTier.updateMany({
    where: { appId: appB.id, key: tier.key },
    data: { monthlyCent: 7_777, yearlyCent: 77_777 },
  });
  await prices.reload(appB.id);
});

afterAll(async () => {
  await cleanUp(PREFIX);
  await prisma.priceTier.deleteMany({ where: { appId: { in: [appA.id, appB.id] } } });
  await prisma.priceList.deleteMany({ where: { appId: { in: [appA.id, appB.id] } } });
  await prisma.app.deleteMany({ where: { id: { in: [appA.id, appB.id] } } });
  await disconnect();
});

/** Organisation mit vollständiger Anschrift (nötig fürs Festschreiben), ohne Abo. */
async function companyWithAddress(label: string) {
  return companies.create(
    {
      name: `${PREFIX} ${label}`,
      street: 'Ziegelgasse',
      houseNumber: '14',
      postalCode: '99423',
      city: 'Weimar',
      country: 'Deutschland',
      contactEmail: `${label}.${Math.random().toString(36).slice(2, 10)}@example.com`,
    },
    actor,
    SOURCE,
  );
}

async function subscribe(
  companyId: string,
  appSlug: string,
  phase: 'inquiry' | 'trial' | 'paying' | 'exempt' | 'ended',
  fields: { priceTier?: string; paymentInterval?: 'monthly' | 'half_yearly' | 'yearly' } = {},
) {
  const created = await subscriptions.create(companyId, { appSlug }, actor, SOURCE);
  // Phase und Felder in EINEM Aufruf: `paying` verlangt die Preisstufe schon beim Wechsel.
  // Ein zahlendes Abo ohne Angabe bekommt die erste Stufe der Preisliste.
  const withTier = phase === 'paying' && fields.priceTier === undefined ? { ...fields, priceTier: prices.read(appA.id).tiers[0]!.key } : fields;
  if (phase !== 'inquiry') await subscriptions.update(created.id, { phase, ...withTier }, actor, SOURCE);
  else if (fields.priceTier !== undefined || fields.paymentInterval !== undefined) {
    await subscriptions.update(created.id, fields, actor, SOURCE);
  }
  return created;
}

const periodOf = (year: number) => ({
  invoiceDate: `${year}-03-01`,
  servicePeriodFrom: `${year}-03-01`,
  servicePeriodUntil: `${year}-03-31`,
});

describe('Eine Organisation, zwei Apps', () => {
  it('führt zwei Abos und zwei Instanzen; der Rechnungslauf macht je Abo eine Rechnung, jede in ihrem Nummernkreis', async () => {
    const company = await companyWithAddress('zwei-apps');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    const subA = await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });
    const subB = await subscribe(company.id, SLUG_B, 'paying', { priceTier: tierKey, paymentInterval: 'yearly' });
    expect(await subscriptions.list(company.id)).toHaveLength(2);

    // Je Abo eine Instanz.
    for (const sub of [subA, subB]) {
      await prisma.instance.create({
        data: { subscriptionId: sub.id, subdomain: `${PREFIX}-${sub.appSlug}`.toLowerCase(), status: 'active' },
      });
    }
    expect(await prisma.instance.count({ where: { subscription: { companyId: company.id } } })).toBe(2);

    // Der Rechnungslauf bildet nur Posten, deren Rhythmus zum Leistungszeitraum passt: der Monat trifft das
    // Monatsabo, das Jahresabo wird gemeldet und fehlt (je Zeitraum ein Lauf).
    const draftOne = await billing.run(company.id, periodOf(YEAR), actor, SOURCE);
    expect(draftOne.drafts).toHaveLength(1);
    expect(draftOne.omitted).toHaveLength(1);
    const euro = (cent: number) => (cent / 100).toFixed(2);
    expect(draftOne.drafts[0]!.lines[0]).toMatchObject({
      appId: appA.id,
      unit: 'MON',
      unitPriceNet: euro(prices.read(appA.id).tiers[0]!.monthlyCent),
    });
    const first = await invoices.finalize(draftOne.drafts[0]!.id, actor, SOURCE);

    // Das Jahr trifft das Jahresabo (Preis aus der Preisliste der App, Einheit ANN); das Monatsabo fehlt dort.
    const year = { ...periodOf(YEAR), servicePeriodFrom: `${YEAR}-01-01`, servicePeriodUntil: `${YEAR}-12-31` };
    const draftTwo = await billing.run(company.id, year, actor, SOURCE);
    expect(draftTwo.drafts).toHaveLength(1);
    expect(draftTwo.drafts[0]!.lines[0]).toMatchObject({ appId: appB.id, unit: 'ANN', unitPriceNet: euro(77_777) });
    expect(await prisma.invoice.count({ where: { companyId: company.id } })).toBe(2);
    const second = await invoices.finalize(draftTwo.drafts[0]!.id, actor, SOURCE);
    // Zwei Apps, zwei Nummernkreise: jede Rechnung trägt das Kürzel ihrer App und beginnt bei 1.
    expect(splitNumber(first.invoiceNumber!)).toEqual({ prefix: 'SBA', year: YEAR, running: 1 });
    expect(splitNumber(second.invoiceNumber!)).toEqual({ prefix: 'SBB', year: YEAR, running: 1 });
  });

  it('bietet den Preisvorschlag je Abo an und verlangt bei mehreren Abos die App', async () => {
    const company = await companyWithAddress('vorschlag');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });
    await subscribe(company.id, SLUG_B, 'paying', { priceTier: tierKey, paymentInterval: 'yearly' });

    await expect(pricing.suggestion(company.id)).rejects.toBeInstanceOf(SubscriptionAmbiguousError);
    const forB = await pricing.suggestion(company.id, undefined, SLUG_B);
    expect(forB.contract).toMatchObject({ appId: appB.id, paymentInterval: 'yearly' });
    expect(forB.contract.tier?.yearlyCent).toBe(77_777);
  });
});

describe('Rechnungslauf', () => {
  it('rechnet befreite Abos nie ab', async () => {
    const company = await companyWithAddress('befreit');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });
    await subscribe(company.id, SLUG_B, 'exempt', { priceTier: tierKey, paymentInterval: 'monthly' });

    const draft = await billing.run(company.id, periodOf(YEAR), actor, SOURCE);
    expect(draft.drafts).toHaveLength(1);
    expect(draft.drafts[0]!.lines[0]!.appId).toBe(appA.id);
  });

  it('weist ab, wenn nichts zu berechnen ist oder ein zahlendes Abo keinen Preis hat — und legt dann nichts an', async () => {
    const none = await companyWithAddress('ohne-zahlend');
    await subscribe(none.id, SLUG_A, 'exempt');
    await expect(billing.run(none.id, periodOf(YEAR), actor, SOURCE)).rejects.toBeInstanceOf(
      InvoiceIncompleteError,
    );

    const gap = await companyWithAddress('ohne-preis');
    // Über den Dienst geht ein zahlendes Abo ohne Stufe nicht mehr (siehe unten); ein Altbestand ist so zu stellen.
    const gapSub = await subscribe(gap.id, SLUG_A, 'inquiry');
    await prisma.subscription.update({ where: { id: gapSub.id }, data: { phase: 'paying', paymentInterval: 'monthly' } });
    await expect(billing.run(gap.id, periodOf(YEAR), actor, SOURCE)).rejects.toMatchObject({
      errorDetail: { missingDetails: [expect.stringContaining('Preisstufe')] },
    });
    expect(await prisma.invoice.count({ where: { companyId: { in: [none.id, gap.id] } } })).toBe(0);
  });
});

describe('Abgeleiteter Status der Organisation', () => {
  it('folgt dem Rang zahlend > befreit > Testphase > Demo > Anfrage > beendet; ohne Abo gilt Anfrage', async () => {
    const company = await createCompany(PREFIX);
    await prisma.subscription.deleteMany({ where: { companyId: company.id } });
    expect(await statusFrom(company.id)).toBe('inquiry');

    const a = await subscribe(company.id, SLUG_A, 'ended');
    expect(await statusFrom(company.id)).toBe('ended');
    expect((await companies.detail(company.id)).status).toBe('ended');

    const b = await subscribe(company.id, SLUG_B, 'trial');
    // Ein beendetes und ein laufendes Abo: die Organisation ist nicht beendet.
    expect((await companies.detail(company.id)).status).toBe('trial');

    await subscriptions.update(a.id, { phase: 'exempt' }, actor, SOURCE);
    expect((await companies.detail(company.id)).status).toBe('exempt');
    await subscriptions.update(b.id, { phase: 'paying', priceTier: prices.read(appA.id).tiers[0]!.key }, actor, SOURCE);
    expect((await companies.detail(company.id)).status).toBe('paying');

    const filtered = await companies.list({ status: ['paying'], search: PREFIX });
    expect(filtered.companies.map((c) => c.id)).toContain(company.id);
  });
});

describe('Rechnungslauf: je Abo eine Rechnung', () => {
  it('zwei zahlende Abos zweier Apps im selben Rhythmus: zwei Entwürfe, je mit der richtigen App, Nummern je App fortlaufend', async () => {
    const company = await companyWithAddress('sammel');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });
    await subscribe(company.id, SLUG_B, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });

    const run = await billing.run(company.id, periodOf(YEAR), actor, SOURCE);
    expect(run.omitted).toEqual([]);
    expect(run.drafts).toHaveLength(2);
    expect(run.drafts.map((d) => d.app?.id).sort()).toEqual([appA.id, appB.id].sort());
    expect(run.drafts.every((d) => d.lines.length === 1 && d.lines[0]!.unit === 'MON')).toBe(true);
    expect(await prisma.invoice.count({ where: { companyId: company.id } })).toBe(2);

    const numbers = [];
    for (const d of run.drafts) numbers.push(splitNumber((await invoices.finalize(d.id, actor, SOURCE)).invoiceNumber!)!);
    expect(numbers.map((n) => n.prefix).sort()).toEqual(['SBA', 'SBB']);

    const april = { ...periodOf(YEAR), servicePeriodFrom: `${YEAR}-04-01`, servicePeriodUntil: `${YEAR}-04-30` };
    const next = await billing.run(company.id, april, actor, SOURCE);
    const again = await invoices.finalize(next.drafts.find((d) => d.app?.id === appA.id)!.id, actor, SOURCE);
    const before = numbers.find((n) => n.prefix === 'SBA')!;
    expect(splitNumber(again.invoiceNumber!)).toEqual({ prefix: 'SBA', year: YEAR, running: before.running + 1 });
  });
});

describe('Rechnungslauf: Überlappung zählt nur Abo-Posten', () => {
  it('ein Einrichtungsposten derselben App im selben Zeitraum sperrt den Lauf nicht', async () => {
    const company = await companyWithAddress('einrichtung');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    const sub = await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });
    const setupLine = (extra: Record<string, unknown>) => ({
      label: 'Einrichtung',
      quantity: 1,
      unit: 'HUR',
      unitPriceNetCent: 5000,
      taxRate: prices.read(appA.id).taxRate,
      appId: appA.id,
      ...extra,
    });
    // Eigener Zeitraum zur App, aber kein Abo-Posten (Einheit Stunde); und einer ohne eigenen Zeitraum.
    await invoices.draftCreate(
      sub.id,
      {
        invoiceDate: `${YEAR}-02-01`,
        servicePeriodFrom: `${YEAR}-01-01`,
        servicePeriodUntil: `${YEAR}-12-31`,
        lines: [setupLine({ periodFrom: `${YEAR}-03-01`, periodUntil: `${YEAR}-03-31` }), setupLine({})],
      } as never,
      actor,
      SOURCE,
    );
    await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).resolves.toMatchObject({ drafts: [expect.objectContaining({ status: 'draft' })] });
  });
});

describe('Rechnungslauf: Abo-Posten ohne Zeitraum', () => {
  it('ein Abo-Posten (MON) ohne eigenen Zeitraum gilt vorsichtshalber als überlappend', async () => {
    const company = await companyWithAddress('ohne-zeitraum');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    const sub = await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });
    await invoices.draftCreate(
      sub.id,
      {
        invoiceDate: `${YEAR}-02-01`,
        servicePeriodFrom: `${YEAR}-01-01`,
        servicePeriodUntil: `${YEAR}-12-31`,
        lines: [
          {
            label: 'Abo ohne Zeitraum',
            quantity: 1,
            unit: 'MON',
            unitPriceNetCent: 5000,
            taxRate: prices.read(appA.id).taxRate,
            appId: appA.id,
          },
        ],
      } as never,
      actor,
      SOURCE,
    );
    await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).rejects.toBeInstanceOf(BillingRunAlreadyDoneError);
  });
});

describe('Rechnungslauf: Rhythmus und Überlappung', () => {
  it('lässt ein Abo weg, dessen Rhythmus nicht zum Zeitraum passt; passt nichts, gibt es 422', async () => {
    const company = await companyWithAddress('rhythmus');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'half_yearly' });
    // Ein Monat ist kein Halbjahr; und ein Zeitraum, der nicht am Monatsersten beginnt, passt nie.
    await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).rejects.toMatchObject({ errorCode: 'invoice_incomplete' });
    const halfYear = { ...periodOf(YEAR), servicePeriodFrom: `${YEAR}-01-01`, servicePeriodUntil: `${YEAR}-06-30` };
    await expect(billing.run(company.id, halfYear, actor, SOURCE)).resolves.toMatchObject({ omitted: [] });
    expect(periodFitsInterval(`${YEAR}-01-15`, `${YEAR}-02-14`, 'monthly')).toBe(false);
  });

  it('erkennt überlappende Zeiträume derselben App (nicht nur den gleichen), andere Apps und spätere Zeiträume nicht', async () => {
    const company = await companyWithAddress('ueberlappung');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'half_yearly' });
    const firstHalf = { ...periodOf(YEAR), servicePeriodFrom: `${YEAR}-01-01`, servicePeriodUntil: `${YEAR}-06-30` };
    await billing.run(company.id, firstHalf, actor, SOURCE);

    // Februar bis Juli überlappt das erste Halbjahr, ohne ihm gleich zu sein:
    const shifted = { ...periodOf(YEAR), servicePeriodFrom: `${YEAR}-02-01`, servicePeriodUntil: `${YEAR}-07-31` };
    await expect(billing.run(company.id, shifted, actor, SOURCE)).rejects.toBeInstanceOf(BillingRunAlreadyDoneError);

    const secondHalf = { ...periodOf(YEAR), servicePeriodFrom: `${YEAR}-07-01`, servicePeriodUntil: `${YEAR}-12-31` };
    await expect(billing.run(company.id, secondHalf, actor, SOURCE)).resolves.toMatchObject({ drafts: [expect.objectContaining({ status: 'draft' })] });
  });
});

describe('Rechnungslauf: kein Doppellauf', () => {
  it('weist denselben Leistungszeitraum mit 409 ab, solange Entwurf oder gültige Rechnung besteht; nach Storno geht es wieder', async () => {
    const company = await companyWithAddress('doppellauf');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });

    const draft = (await billing.run(company.id, periodOf(YEAR), actor, SOURCE)).drafts[0]!;
    await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).rejects.toMatchObject({
      errorCode: 'billing_run_already_done',
      status: 409,
    });
    const final = await invoices.finalize(draft.id, actor, SOURCE);
    await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).rejects.toBeInstanceOf(
      BillingRunAlreadyDoneError,
    );
    expect(await prisma.invoice.count({ where: { companyId: company.id } })).toBe(1);

    await invoices.cancel(final.id, 'Doppellauf-Test', actor, SOURCE);
    await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).resolves.toMatchObject({
      drafts: [expect.objectContaining({ status: 'draft' })],
    });
  });
});

describe('Rechnungslauf: gleichzeitig', () => {
  it('zwei gleichzeitige Läufe: genau ein Entwurf, der andere 409', async () => {
    for (let round = 0; round < 3; round += 1) {
      const company = await companyWithAddress(`parallel-${round}`);
      const tierKey = prices.read(appA.id).tiers[0]!.key;
      await subscribe(company.id, SLUG_A, 'paying', { priceTier: tierKey, paymentInterval: 'monthly' });

      const results = await Promise.allSettled([
        billing.run(company.id, periodOf(YEAR), actor, SOURCE),
        billing.run(company.id, periodOf(YEAR), actor, SOURCE),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).toBeInstanceOf(BillingRunAlreadyDoneError);
      expect(await prisma.invoice.count({ where: { companyId: company.id } })).toBe(1);
    }
  });
});

describe('Abweichender Betrag am Abo', () => {
  it('zeigt und setzt den Betrag mit Nachweis im Audit; ein Aufruf ohne Betrag ändert nichts', async () => {
    const company = await companyWithAddress('betrag');
    const sub = await subscribe(company.id, SLUG_A, 'paying');

    await subscriptions.setAmount(sub.id, { customAmount: 49.5 }, actor, SOURCE);
    expect(await subscriptions.amount(sub.id, actor, SOURCE)).toEqual({
      subscriptionId: sub.id,
      customAmount: '49.50',
    });
    const writes = () => prisma.auditLog.count({ where: { objectId: sub.id, action: AUDIT_ACTION.companyPaymentDetailsUpdated } });
    expect(await writes()).toBe(1);

    // Ohne Betrag im Body bleibt er, und es gibt keinen Nachweis.
    await subscriptions.setAmount(sub.id, {}, actor, SOURCE);
    expect((await subscriptions.amount(sub.id, actor, SOURCE)).customAmount).toBe('49.50');
    // Derselbe Betrag noch einmal ist keine Änderung.
    await subscriptions.setAmount(sub.id, { customAmount: 49.5 }, actor, SOURCE);
    expect(await writes()).toBe(1);
    expect(
      await prisma.auditLog.count({ where: { objectId: sub.id, action: AUDIT_ACTION.companyPaymentDetailsRead } }),
    ).toBe(2);

    await subscriptions.setAmount(sub.id, { customAmount: null }, actor, SOURCE);
    expect((await subscriptions.amount(sub.id, actor, SOURCE)).customAmount).toBeNull();
    expect(await writes()).toBe(2);
  });

  it('lehnt einen Betrag von 0 oder darunter ab (kostenfrei ist die Phase befreit)', async () => {
    const dto = plainToInstance(SubscriptionAmountDto, { customAmount: 0 });
    expect((await validate(dto)).map((e) => e.property)).toContain('customAmount');
    expect(await validate(plainToInstance(SubscriptionAmountDto, { customAmount: 0.01 }))).toHaveLength(0);
  });
});

describe('Phasenwechsel je Abo', () => {
  it('legt ein Abo nur als Anfrage oder Demo an; alles andere geht über den Wechsel', async () => {
    const company = await companyWithAddress('anlegen');
    await expect(
      subscriptions.create(company.id, { appSlug: SLUG_A, phase: 'trial' }, actor, SOURCE),
    ).rejects.toMatchObject({ errorCode: 'subscription_phase_not_allowed' });
    expect(await prisma.subscription.count({ where: { companyId: company.id } })).toBe(0);
    const demo = await subscriptions.create(company.id, { appSlug: SLUG_A, phase: 'demo' }, actor, SOURCE);
    expect(demo.phase).toBe('demo');
  });

  it('ändert Felder und Phase in einer Transaktion: scheitert das eine, gilt das andere nicht', async () => {
    const company = await companyWithAddress('atomar');
    const sub = await subscribe(company.id, SLUG_A, 'inquiry');
    // Unbekannte Preisstufe + Phasenwechsel: nichts davon darf gelten.
    await expect(
      subscriptions.update(sub.id, { phase: 'paying', priceTier: 'gibt-es-nicht' }, actor, SOURCE),
    ).rejects.toBeInstanceOf(PriceTierUnknownError);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('inquiry');
    // Gleiche Phase ohne Felder: unverändert.
    await expect(subscriptions.update(sub.id, { phase: 'inquiry' }, actor, SOURCE)).rejects.toBeInstanceOf(
      StatusUnchangedError,
    );
  });

  it('wechselt nur das gemeinte Abo, schreibt Notiz und Audit und weist denselben Wechsel ab', async () => {
    const company = await companyWithAddress('phasen');
    const a = await subscribe(company.id, SLUG_A, 'paying');
    const b = await subscribe(company.id, SLUG_B, 'paying');

    await subscriptions.update(a.id, { phase: 'ended' }, actor, SOURCE);

    const rows = await prisma.subscription.findMany({ where: { companyId: company.id } });
    expect(rows.find((r) => r.id === a.id)).toMatchObject({ phase: 'ended' });
    expect(rows.find((r) => r.id === a.id)!.endedAt).not.toBeNull();
    expect(rows.find((r) => r.id === b.id)!.phase).toBe('paying');

    const notes = (await notesFrom(company.id)).filter((n) => n.text.includes('Zahlend → Archiviert'));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain(`App ${SLUG_A}`);
    expect(await auditFrom(company.id, AUDIT_ACTION.companyStatusChanged)).toEqual(
      expect.arrayContaining([expect.objectContaining({ objectId: company.id })]),
    );

    await expect(subscriptions.update(a.id, { phase: 'ended' }, actor, SOURCE)).rejects.toBeInstanceOf(
      StatusUnchangedError,
    );
    // Ein Neustart nimmt das Enddatum zurück (die Löschfrist beginnt beim nächsten Ende neu).
    await subscriptions.update(a.id, { phase: 'trial' }, actor, SOURCE);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: a.id } })).endedAt).toBeNull();
  });

  it('legt je App höchstens ein Abo an', async () => {
    const company = await companyWithAddress('doppelt');
    await subscribe(company.id, SLUG_A, 'inquiry');
    await expect(subscriptions.create(company.id, { appSlug: SLUG_A }, actor, SOURCE)).rejects.toBeInstanceOf(
      SubscriptionExistsError,
    );
  });
});

describe('Testphase → zahlend nach der Dauer der jeweiligen App', () => {
  it('wechselt nur das Abo, dessen App-Testphase (trialDays) vorbei ist', async () => {
    const company = await companyWithAddress('testphase');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    const a = await subscribe(company.id, SLUG_A, 'trial', { priceTier: tierKey });
    const b = await subscribe(company.id, SLUG_B, 'trial', { priceTier: tierKey });
    // Beide starteten vor 8 Tagen: App A hat 14 Tage Testphase, App B nur 7.
    const start = datePlusDays(today(), -8);
    await subscriptions.update(a.id, { startedAt: start }, actor, SOURCE);
    await subscriptions.update(b.id, { startedAt: start }, actor, SOURCE);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: a.id } })).trialEndsAt).toEqual(
      toDate(datePlusDays(start, 14)),
    );
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: b.id } })).trialEndsAt).toEqual(
      toDate(datePlusDays(start, 7)),
    );

    await schedule.runFrom({ actor: 'schedule-test', userId: null });

    const phases = Object.fromEntries(
      (await prisma.subscription.findMany({ where: { companyId: company.id } })).map((s) => [s.id, s.phase]),
    );
    expect(phases[a.id]).toBe('trial');
    expect(phases[b.id]).toBe('paying');
    expect(await auditFrom(company.id, AUDIT_ACTION.companyStatusAutomatic)).toHaveLength(1);
  });
});

describe('Demo je App', () => {
  it('lehnt Anlage und Wechsel nach demo mit 422 ab, wenn die Demo der App abgeschaltet ist', async () => {
    const company = await companyWithAddress('demo-aus');
    await expect(
      subscriptions.create(company.id, { appSlug: SLUG_B, phase: 'demo' }, actor, SOURCE),
    ).rejects.toMatchObject({ errorCode: 'demo_disabled', status: 422 });
    const sub = await subscriptions.create(company.id, { appSlug: SLUG_B }, actor, SOURCE);
    await expect(subscriptions.update(sub.id, { phase: 'demo' }, actor, SOURCE)).rejects.toMatchObject({
      errorCode: 'demo_disabled',
      status: 422,
    });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('inquiry');
    // App A hat die Demo an.
    const ok = await subscriptions.create(company.id, { appSlug: SLUG_A, phase: 'demo' }, actor, SOURCE);
    expect(ok.phase).toBe('demo');
  });
});

describe('Befreit nur von Hand', () => {
  it('der manuelle Abo-Endpunkt setzt exempt; der Zeitplan lässt befreite Abos unberührt', async () => {
    const company = await companyWithAddress('befreit');
    const sub = await subscribe(company.id, SLUG_A, 'exempt');
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('exempt');
    await schedule.runFrom({ actor: 'schedule-test', userId: null });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('exempt');
  });

  it('der Zeitplan setzt nie exempt: ein fälliges Abo wird zahlend, nicht befreit', async () => {
    const company = await companyWithAddress('nie-befreit');
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    const sub = await subscribe(company.id, SLUG_A, 'trial', { priceTier: tierKey });
    await prisma.subscription.update({ where: { id: sub.id }, data: { trialEndsAt: toDate(today()) } });
    await schedule.runFrom({ actor: 'schedule-test', userId: null });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('paying');
  });
});

describe('Testphase von Hand verlängern', () => {
  async function trialIn(label: string, endsIn: number, withPrice = false) {
    const company = await companyWithAddress(label);
    const tierKey = prices.read(appA.id).tiers[0]!.key;
    const sub = await subscribe(company.id, SLUG_A, 'trial', withPrice ? { priceTier: tierKey } : {});
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { trialEndsAt: toDate(datePlusDays(today(), endsIn)) },
    });
    return { company, sub };
  }
  const trialEnd = async (id: string) =>
    (await prisma.subscription.findUniqueOrThrow({ where: { id } })).trialEndsAt;

  it('setzt nur trialEndsAt, schreibt Notiz mit Begründung und Audit mit alt/neu', async () => {
    const { company, sub } = await trialIn('verlaengern', 5);
    const before = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
    const target = datePlusDays(today(), 30);
    await subscriptions.extendTrial(sub.id, { trialEndsAt: target, note: 'Verein braucht mehr Zeit' }, actor, SOURCE);

    const after = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
    expect(after.trialEndsAt).toEqual(toDate(target));
    expect({ ...after, trialEndsAt: null, updatedAt: null }).toEqual({ ...before, trialEndsAt: null, updatedAt: null });
    expect((await notesFrom(company.id)).some((n) => n.bySystem && n.text.includes('Verein braucht mehr Zeit'))).toBe(true);
    const [entry] = await prisma.auditLog.findMany({
      where: { objectId: sub.id, action: AUDIT_ACTION.trialExtended },
    });
    expect(entry!.beforeValue).toEqual({ trialEndsAt: datePlusDays(today(), 5) });
    expect(entry!.afterValue).toEqual({ trialEndsAt: target, reason: 'Verein braucht mehr Zeit', notifyCustomer: false });
  });

  it('verlangt Phase Testphase, ein späteres Datum und höchstens 365 Tage Vorlauf', async () => {
    const { sub } = await trialIn('grenzen', 5);
    const extend = (trialEndsAt: string) => subscriptions.extendTrial(sub.id, { trialEndsAt, note: 'x' }, actor, SOURCE);
    const rejected = { errorCode: 'trial_extension_not_allowed', status: 422 };
    await expect(extend(datePlusDays(today(), 5))).rejects.toMatchObject(rejected);
    await expect(extend(datePlusDays(today(), 2))).rejects.toMatchObject(rejected);
    await expect(extend(datePlusDays(today(), 366))).rejects.toMatchObject(rejected);
    // Nach dem alten Ende, aber nicht nach heute: abgelehnt.
    const past = await trialIn('vergangen', -10);
    await expect(
      subscriptions.extendTrial(past.sub.id, { trialEndsAt: datePlusDays(today(), -2), note: 'x' }, actor, SOURCE),
    ).rejects.toMatchObject(rejected);
    await expect(
      subscriptions.extendTrial(past.sub.id, { trialEndsAt: today(), note: 'x' }, actor, SOURCE),
    ).rejects.toMatchObject(rejected);
    await expect(extend(datePlusDays(today(), 365))).resolves.toBeDefined();

    const other = await companyWithAddress('keine-testphase');
    const paying = await subscribe(other.id, SLUG_A, 'inquiry');
    await expect(
      subscriptions.extendTrial(paying.id, { trialEndsAt: datePlusDays(today(), 9), note: 'x' }, actor, SOURCE),
    ).rejects.toMatchObject(rejected);
    await expect(
      subscriptions.extendTrial('00000000-0000-4000-8000-000000000000', { trialEndsAt: datePlusDays(today(), 9), note: 'x' }, actor, SOURCE),
    ).rejects.toMatchObject({ errorCode: 'subscription_not_found' });
  });

  it('verlangt eine Begründung', async () => {
    const check = async (note: unknown) =>
      (await validate(plainToInstance(TrialExtensionDto, { trialEndsAt: '2098-01-01', note }))).length;
    expect(await check('')).toBeGreaterThan(0);
    expect(await check('   ')).toBeGreaterThan(0);
    expect(await check(undefined)).toBeGreaterThan(0);
    expect(await check('a'.repeat(4001))).toBeGreaterThan(0);
    expect(await check('Grund')).toBe(0);
  });

  it('der Zeitplan nimmt das neue Datum: fälliges Abo bleibt nach der Verlängerung in der Testphase', async () => {
    const { sub } = await trialIn('zeitplan', 0, true);
    await subscriptions.extendTrial(sub.id, { trialEndsAt: datePlusDays(today(), 5), note: 'Aufschub' }, actor, SOURCE);
    await schedule.runFrom({ actor: 'schedule-test', userId: null });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('trial');
    expect(await trialEnd(sub.id)).toEqual(toDate(datePlusDays(today(), 5)));
  });

  it('rennsicher: zwei gleichzeitige Verlängerungen — genau eine gilt, eine Notiz, ein Audit-Eintrag', async () => {
    const { company, sub } = await trialIn('rennen', 5);
    const target = datePlusDays(today(), 20);
    const results = await Promise.allSettled([
      subscriptions.extendTrial(sub.id, { trialEndsAt: target, note: 'eins' }, actor, SOURCE),
      subscriptions.extendTrial(sub.id, { trialEndsAt: target, note: 'zwei' }, actor, SOURCE),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ errorCode: 'trial_extension_not_allowed' });
    expect(await trialEnd(sub.id)).toEqual(toDate(target));
    expect((await notesFrom(company.id)).filter((n) => n.text.startsWith('Testphase verlängert'))).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { objectId: sub.id, action: AUDIT_ACTION.trialExtended } })).toBe(1);
  });
});

describe('Zahlungsziel je Rechnung', () => {
  const line = (appId: string, taxRate: number) => ({
    label: `Posten ${taxRate}`,
    quantity: 1,
    unitPriceNetCent: 1000,
    taxRate,
    appId,
    periodFrom: `${YEAR}-03-01`,
    periodUntil: `${YEAR}-03-31`,
  });
  const dueOf = async (id: string) => (await prisma.invoice.findUniqueOrThrow({ where: { id } })).dueDate;

  it('gilt das Ziel der Preisliste der App des Abos — im Entwurf und beim Festschreiben', async () => {
    const stored = async (appId: string) => (await prisma.priceList.findUniqueOrThrow({ where: { appId } })).paymentTermDays;
    const [oldA, oldB] = [await stored(appA.id), await stored(appB.id)];
    await prisma.priceList.update({ where: { appId: appA.id }, data: { paymentTermDays: 30 } });
    await prisma.priceList.update({ where: { appId: appB.id }, data: { paymentTermDays: 10 } });
    await prices.reload(appA.id);
    await prices.reload(appB.id);
    try {
      const company = await companyWithAddress('ziel');
      const subA = await subscribe(company.id, SLUG_A, 'paying');
      const subB = await subscribe(company.id, SLUG_B, 'paying');
      const base = { ...periodOf(YEAR), servicePeriodUntil: `${YEAR}-03-31` };
      const a = await invoices.draftCreate(subA.id, { ...base, lines: [line(appA.id, 19)] }, actor, SOURCE);
      const b = await invoices.draftCreate(subB.id, { ...base, lines: [line(appB.id, 7)] }, actor, SOURCE);
      expect(await dueOf(a.id)).toEqual(toDate(`${YEAR}-03-31`));
      expect(await dueOf(b.id)).toEqual(toDate(`${YEAR}-03-11`));
      expect((await invoices.finalize(a.id, actor, SOURCE)).dueDate).toBe(`${YEAR}-03-31`);
      expect((await invoices.finalize(b.id, actor, SOURCE)).dueDate).toBe(`${YEAR}-03-11`);
      // Ein Posten einer fremden App gehört nicht in die Rechnung dieses Abos.
      await expect(
        invoices.draftCreate(subA.id, { ...base, lines: [line(appB.id, 19)] }, actor, SOURCE),
      ).rejects.toBeInstanceOf(InvoiceIncompleteError);
    } finally {
      await prisma.priceList.update({ where: { appId: appA.id }, data: { paymentTermDays: oldA } });
      await prisma.priceList.update({ where: { appId: appB.id }, data: { paymentTermDays: oldB } });
      await prices.reload(appA.id);
      await prices.reload(appB.id);
    }
  });
});

describe('Rechnungslauf ohne Preisliste', () => {
  it('lehnt eine App ohne Preisliste mit einem BusinessError ab und legt nichts an', async () => {
    const slug = `${PREFIX}-ohne-liste`;
    const bare = await ensureApp(slug, 'SBZ');
    // `ensureApp` gibt der Prüf-App Vorgabestufen; diese App soll gerade keine Preisliste haben.
    await prisma.priceTier.deleteMany({ where: { appId: bare.id } });
    await prisma.priceList.deleteMany({ where: { appId: bare.id } });
    try {
      const company = await companyWithAddress('ohne-liste');
      const sub = await subscribe(company.id, slug, 'inquiry');
      await prisma.subscription.update({
        where: { id: sub.id },
        data: { phase: 'paying', paymentInterval: 'monthly', customAmount: '10.00' },
      });
      await expect(billing.run(company.id, periodOf(YEAR), actor, SOURCE)).rejects.toMatchObject({
        errorCode: 'price_list_missing',
        status: 409,
      });
      expect(await prisma.invoice.count({ where: { companyId: company.id } })).toBe(0);
    } finally {
      await prisma.subscription.deleteMany({ where: { appId: bare.id } });
      await prisma.app.deleteMany({ where: { id: bare.id } });
    }
  });
});

describe('Wirksame Stufe eines zahlenden Abos', () => {
  it('ein Wechsel nach paying mit archivierter oder fremder Stufe wird abgelehnt (400); priceTierActive zeigt die Gültigkeit', async () => {
    const company = await companyWithAddress('wirksam');
    const sub = await subscribe(company.id, SLUG_A, 'trial');
    const tier = { label: 'T', monthlyCent: 1, halfYearlyCent: 5, yearlyCent: 10, setupCent: 0, sortOrder: 70 };
    await prisma.priceTier.createMany({
      data: [
        { appId: appA.id, key: `${PREFIX}-w-alt`, archivedAt: new Date(), ...tier },
        { appId: appB.id, key: `${PREFIX}-w-fremd`, ...tier },
      ],
    });
    for (const key of [`${PREFIX}-w-alt`, `${PREFIX}-w-fremd`]) {
      await expect(subscriptions.update(sub.id, { phase: 'paying', priceTier: key }, actor, SOURCE)).rejects.toMatchObject({
        errorCode: 'price_tier_unknown',
        status: 400,
      });
    }
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('trial');

    // Ein zahlendes Abo bekommt auch ohne Phasenwechsel keine ungültige Stufe.
    const good = prices.read(appA.id).tiers[0]!.key;
    await subscriptions.update(sub.id, { phase: 'paying', priceTier: good }, actor, SOURCE);
    await expect(subscriptions.update(sub.id, { priceTier: `${PREFIX}-w-alt` }, actor, SOURCE)).rejects.toMatchObject({ status: 400 });
    expect((await subscriptions.list(company.id))[0]).toMatchObject({ priceTier: good, priceTierActive: true });

    // Archiviert nach dem Setzen: das Feld zeigt es.
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: `${PREFIX}-w-alt` } });
    expect((await subscriptions.list(company.id))[0]).toMatchObject({ priceTierActive: false });
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: null } });
    expect((await subscriptions.list(company.id))[0]).toMatchObject({ priceTierActive: null });
  });
});

describe('Zahlendes Abo braucht eine Stufe', () => {
  it('lehnt den Wechsel nach „zahlend" ohne Preisstufe mit 422 ab; mit Stufe im selben Aufruf geht er', async () => {
    const company = await companyWithAddress('ohne-stufe');
    const sub = await subscribe(company.id, SLUG_A, 'trial');
    await expect(subscriptions.update(sub.id, { phase: 'paying' }, actor, SOURCE)).rejects.toMatchObject({
      errorCode: 'price_tier_required',
      status: 422,
    });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).phase).toBe('trial');
    const tier = prices.read(appA.id).tiers[0]!.key;
    expect((await subscriptions.update(sub.id, { phase: 'paying', priceTier: tier }, actor, SOURCE)).phase).toBe('paying');
    // Eine am Abo vorhandene Stufe zählt nur, solange sie aktiv ist und zur App gehört.
    const other = await subscribe((await companyWithAddress('stufe-archiv')).id, SLUG_A, 'trial');
    await prisma.priceTier.create({
      data: { appId: appA.id, key: `${PREFIX}-alt`, label: 'Alt', monthlyCent: 1, halfYearlyCent: 5, yearlyCent: 10, setupCent: 0, sortOrder: 99, archivedAt: new Date() },
    });
    await prisma.subscription.update({ where: { id: other.id }, data: { priceTier: `${PREFIX}-alt` } });
    await expect(subscriptions.update(other.id, { phase: 'paying' }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required' });
    // Der Schlüssel einer anderen App ist für dieses Abo keine Stufe.
    await prisma.subscription.update({ where: { id: other.id }, data: { priceTier: `${PREFIX}-nur-b` } });
    await prisma.priceTier.create({
      data: { appId: appB.id, key: `${PREFIX}-nur-b`, label: 'B', monthlyCent: 1, halfYearlyCent: 5, yearlyCent: 10, setupCent: 0, sortOrder: 98 },
    });
    await expect(subscriptions.update(other.id, { phase: 'paying' }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required' });
    await prisma.subscription.update({ where: { id: other.id }, data: { priceTier: tier } });
    expect((await subscriptions.update(other.id, { phase: 'paying' }, actor, SOURCE)).phase).toBe('paying');
    // Die Pause setzt und hebt nur die Automatik: von Hand weder hinein noch zurück auf `paying` (422).
    await prisma.subscription.update({ where: { id: sub.id }, data: { phase: 'paused', priceTier: `${PREFIX}-alt` } });
    await expect(subscriptions.update(sub.id, { phase: 'paying' }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'phase_transition_invalid', status: 422 });
    await prisma.subscription.update({ where: { id: sub.id }, data: { phase: 'paying' } });

    // Eine neu gesetzte Stufe muss in JEDER Phase aktiv sein (auch ohne Phase im PATCH und in der Pause).
    await expect(subscriptions.update(sub.id, { priceTier: `${PREFIX}-nur-b` }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_unknown', status: 400 });
    await prisma.subscription.update({ where: { id: sub.id }, data: { phase: 'paused', priceTier: null } });
    await expect(subscriptions.update(sub.id, { priceTier: `${PREFIX}-alt` }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_unknown', status: 400 });
    await prisma.subscription.update({ where: { id: sub.id }, data: { phase: 'paying', priceTier: `${PREFIX}-alt` } });

    // Stufe oder Betrag entfernen, bis nichts Abrechenbares bleibt: 422. Mit Betrag geht das Entfernen der Stufe.
    await expect(subscriptions.update(sub.id, { priceTier: null }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required', status: 422 });
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: null, customAmount: 5 } });
    await expect(subscriptions.setAmount(sub.id, { customAmount: null }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required', status: 422 });
    // Archivierte Stufe (Bestandsschutz) genügt dafür nicht, eine aktive schon.
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: `${PREFIX}-alt` } });
    await expect(subscriptions.setAmount(sub.id, { customAmount: null }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required' });
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: tier } });
    await expect(subscriptions.setAmount(sub.id, { customAmount: null }, actor, SOURCE)).resolves.toBeDefined();

    // Von Hand pausieren geht nie; ein pausiertes Abo ist gegen das Entfernen genauso gesperrt.
    const fresh = await subscribe((await companyWithAddress('pause-aus-trial')).id, SLUG_A, 'trial');
    await prisma.subscription.update({ where: { id: fresh.id }, data: { priceTier: `${PREFIX}-alt` } });
    await expect(subscriptions.update(fresh.id, { phase: 'paused' }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'phase_transition_invalid', status: 422 });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: fresh.id } })).phase).toBe('trial');
    await prisma.subscription.update({ where: { id: sub.id }, data: { phase: 'paused', priceTier: `${PREFIX}-alt`, customAmount: null } });
    await expect(subscriptions.update(sub.id, { priceTier: null }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required', status: 422 });
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: null, customAmount: 5 } });
    await expect(subscriptions.setAmount(sub.id, { customAmount: null }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required', status: 422 });

    // Aus der Pause gehen von Hand nur `ended` und `exempt`; trial/inquiry/demo/paying umgingen die Zahlung.
    for (const target of ['trial', 'inquiry', 'demo', 'paying'] as const) {
      await expect(subscriptions.update(sub.id, { phase: target }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'phase_transition_invalid', status: 422 });
    }
    expect((await subscriptions.update(sub.id, { phase: 'ended' }, actor, SOURCE)).phase).toBe('ended');
  });

  it('der Betrag lässt sich nicht entfernen, um eine archivierte Stufe wieder in Kraft zu setzen', async () => {
    const company = await companyWithAddress('betrag-umweg');
    const sub = await subscribe(company.id, SLUG_A, 'trial');
    await prisma.priceTier.create({
      data: { appId: appA.id, key: `${PREFIX}-umweg`, label: 'U', monthlyCent: 1, halfYearlyCent: 5, yearlyCent: 10, setupCent: 0, sortOrder: 97, archivedAt: new Date() },
    });
    await prisma.subscription.update({ where: { id: sub.id }, data: { priceTier: `${PREFIX}-umweg` } });
    await subscriptions.setAmount(sub.id, { customAmount: 0.01 }, actor, SOURCE);
    expect((await subscriptions.update(sub.id, { phase: 'paying' }, actor, SOURCE)).phase).toBe('paying');
    await expect(subscriptions.setAmount(sub.id, { customAmount: null }, actor, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required', status: 422 });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).customAmount).not.toBeNull();
  });
});
