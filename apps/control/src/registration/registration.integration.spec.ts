import { randomUUID } from 'crypto';
import type { ConfigService } from '@nestjs/config';
import { datePlusDays, today } from '@saas-instant/shared';
import type { AppsService } from '../apps/apps.service';
import { AppKeyService } from '../apps/app-key.service';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { InstanceContractService } from '../instances/instance-contract.service';
import { InstanceProvisioningService } from '../instances/instance-provisioning.service';
import { InstanceService } from '../instances/instance.service';
import { InvitationSendService } from '../instances/invitation-send.service';
import { CryptoService } from '../crypto/crypto.service';
import { companyContactEmailIndex } from '../crypto/field-crypto';
import { IssuerConfigService } from '../invoices/document/issuer.config';
import { IntakeAccessService } from '../intake/intake-access.service';
import { IntakeCompletionHook } from '../intake/intake-completion.hook';
import type { IntakeSendService } from '../intake/intake-send.service';
import { IntakeService } from '../intake/intake.service';
import { MailSendError } from '../mail/mail.service';
import type { MailService } from '../mail/mail.service';
import { ConsentService } from '../consent/consent.service';
import { AppInquiryKeyGuard } from '../public/app-inquiry-key.guard';
import { PublicService } from '../public/public.service';
import { InquiryKeyError } from '../public/public.errors';
import { SubscriptionService } from '../subscriptions/subscription.service';
import { NotAwaitingApprovalError } from '../subscriptions/subscription.errors';
import { confirmationPending } from '../tasks/sources/confirmation-pending.source';
import { registrationReview } from '../tasks/sources/registration-review.source';
import type { TasksContext } from '../tasks/tasks.types';
import { ProviderMock, mockProvisioner, registryOf, unreachableReleases } from '../test-support/provider-mock';
import { cleanUp, disconnect, newPrefix, prisma, waitUntil } from '../test-support/company-provisioning';
import { domainQuotaKey } from '../public/quota-key';
import { RegistrationPublicController } from './registration-public.controller';
import { registrationNoInstance } from '../tasks/sources/registration-no-instance.source';
import { AwaitingApprovalError, ConfirmationThrottledError } from '../subscriptions/subscription.errors';
import { AUTOMATIC_INSTANCES_PER_APP_PER_DAY, RegistrationService } from './registration.service';

/**
 * Die Registrierung über den öffentlichen Anfrageweg gegen eine ECHTE Datenbank — von der Anfrage je App über
 * Bestätigung und Erfassungsbogen bis zu Instanz, Einladung und Freigabe. Anbieter (Coolify) und Postausgang
 * sind Attrappen; alles andere ist echt, damit die Rennen (Einlösen, Freigabe) wirklich laufen.
 */

jest.setTimeout(60_000);

const PREFIX = newPrefix('registration');
const SOURCE = { ip: '203.0.113.7', userAgent: 'Jest-Integration' };
const ADMIN = { userId: null, name: 'sam' };
const SLUG_A = `${PREFIX}-a`;
const SLUG_B = `${PREFIX}-b`;
const TERMS = {
  terms: true,
  termsWording: 'Ich stimme den Allgemeinen Geschäftsbedingungen zu und frage als Organisation an.',
  termsVersion: '01.01.2026',
};

const audit = new AuditService(prisma);
const config = {
  get: (key: string, fallback?: string) =>
    ({
      CONTROL_APP_URL: 'https://verwaltung.example.com',
      CONTROL_INSTANCE_BASE_DOMAIN: 'example.com',
      CONTROL_INSTANCE_SMTP_HOST: 'mail.example.com',
      CONTROL_INSTANCE_SMTP_USER: 'noreply@example.com',
      CONTROL_INSTANCE_SMTP_PASS: 'attrappe-passwort',
      CONTROL_INSTANCE_SMTP_FROM: 'Mein Produkt <noreply@example.com>',
    })[key] ?? fallback,
} as unknown as ConfigService;
const crypto = new CryptoService({ get: () => 'test-schluessel-mindestens-32-zeichen-lang-x' } as never);
const apps = { ready: async () => undefined } as unknown as AppsService;

interface Mailbox {
  confirmations: { email: string; link: string; kind: string; appSlug?: string }[];
  demos: { email: string; appSlug?: string }[];
  setupLinks: string[];
  rejections: string[];
}

function build() {
  const box: Mailbox = { confirmations: [], demos: [], setupLinks: [], rejections: [] };
  const mail = {
    async sendInquiryNotification() {},
    async sendConsentConfirmation() {},
    async sendRegistrationConfirmation(email: string, link: string, _days: number, kind: string, appSlug?: string) {
      box.confirmations.push({ email, link, kind, appSlug });
    },
    async sendDemoAccess(email: string, appSlug?: string) {
      box.demos.push({ email, appSlug });
    },
    async sendSetupLink(email: string) {
      box.setupLinks.push(email);
    },
    async sendRegistrationRejected(email: string) {
      box.rejections.push(email);
      return { subject: 'Zu eurer Buchung', snapshot: 'Absage (Prüfsnapshot)' };
    },
  } as unknown as MailService;

  const mock = new ProviderMock();
  const contract = new InstanceContractService(config);
  const invitation = new InvitationSendService(prisma, audit, crypto, contract, mail);
  const provisioning = new InstanceProvisioningService(
    prisma,
    audit,
    contract,
    registryOf(mockProvisioner(mock)),
    async () => undefined,
    async () => true,
    crypto,
    invitation,
  );
  const instances = new InstanceService(prisma, audit, crypto, contract, provisioning, registryOf(mockProvisioner(mock)), undefined, unreachableReleases as never);
  const subscriptions = new SubscriptionService(prisma, audit, {} as IntakeSendService, apps);
  const accesses = new IntakeAccessService(prisma, audit);
  const hook = new IntakeCompletionHook();
  const reported: string[] = [];
  const intake = new IntakeService(
    prisma,
    audit,
    accesses,
    new IssuerConfigService(config),
    { reportReceipt: async (id: string) => void reported.push(id) } as unknown as IntakeSendService,
    hook,
  );
  const registration = new RegistrationService(prisma, config, subscriptions, accesses, instances, mail, hook);
  registration.onModuleInit();
  const pub = new PublicService(prisma, audit, mail, config, new ConsentService(prisma, audit, mail, config));
  return { box, pub, registration, intake, subscriptions, instances, provisioning, accesses, mock };
}

const keys = new AppKeyService(prisma, audit, apps);

/** Ein vollständig ausgefüllter Erfassungsbogen (Überweisung). */
const form = (email: string, extra: Record<string, string> = {}) => ({
  name: `${PREFIX} Solawi`,
  legalForm: 'eingetragene Genossenschaft',
  street: 'Hauptstraße',
  houseNumber: '4',
  postalCode: '79576',
  city: 'Weil am Rhein',
  contactName: 'Lena Brandt',
  contactEmail: email,
  contactPhone: '+49 7621 123456',
  paymentInterval: 'yearly',
  paymentMethod: 'bank_transfer',
  ...extra,
});

// Eigene Domäne je Adresse: das Kontingent je App und Domäne soll die übrigen Tests nicht berühren.
const newAddress = () => `${PREFIX}-${randomUUID().slice(0, 8)}@${randomUUID().slice(0, 8)}.example`;
const tokenOf = (link: string) => link.split('/').pop() as string;
const companyOf = async (email: string) =>
  prisma.company.findFirstOrThrow({ where: { contactEmailIdx: companyContactEmailIndex(email) } });
const subscriptionOf = async (companyId: string, slug: string) =>
  prisma.subscription.findFirstOrThrow({ where: { companyId, app: { slug } }, include: { instance: true } });

async function through(
  kind: 'trial' | 'paid',
  email: string,
  slug = SLUG_A,
  env = build(),
): Promise<{ env: ReturnType<typeof build>; companyId: string; subscriptionId: string; intakeToken: string }> {
  await env.pub.inquiry(slug, { inquiryKind: kind, email, name: 'Lena', company: `${PREFIX} Solawi`, ...TERMS }, SOURCE);
  const company = await companyOf(email);
  const sent = env.box.confirmations.at(-1)!;
  const confirmed = await env.registration.confirm(tokenOf(sent.link), SOURCE);
  if (confirmed.kind !== 'form') throw new Error('Bestätigung führte nicht zum Erfassungsbogen');
  const sub = await subscriptionOf(company.id, slug);
  return { env, companyId: company.id, subscriptionId: sub.id, intakeToken: confirmed.intakeToken };
}

const context = (): TasksContext => ({
  prisma,
  todayDay: today(),
  now: new Date(),
  since: today(),
  limit: 500,
  priceTables: new Map(),
  outbox: [],
});

beforeAll(async () => {
  for (const slug of [SLUG_A, SLUG_B]) {
    await prisma.app.create({
      data: { slug, name: `App ${slug}`, manifestText: '', manifestHash: '', demoEnabled: true, trialDays: 10 },
    });
  }
  await prisma.app.update({ where: { slug: SLUG_B }, data: { demoEnabled: false } });
  // Preisstufen: `stufe-a` gehört nur zu App A, `nur-b` nur zu App B (die Freigabe prüft die Zugehörigkeit).
  const tier = { monthlyCent: 100, halfYearlyCent: 550, yearlyCent: 1100, setupCent: 0, maxPersons: null, sortOrder: 0 };
  for (const [slug, key] of [[SLUG_A, 'stufe-a'], [SLUG_B, 'nur-b']] as const) {
    const app = await prisma.app.findUniqueOrThrow({ where: { slug } });
    await prisma.priceTier.create({ data: { appId: app.id, key, label: key, ...tier } });
  }
});

afterAll(async () => {
  await cleanUp(PREFIX);
  await prisma.priceTier.deleteMany({ where: { app: { slug: { startsWith: PREFIX } } } });
  await prisma.app.updateMany({ where: { slug: { startsWith: PREFIX } }, data: { active: false, inquiryKeyHash: null } });
  // Alle Apps dieser Suite aus: sonst nimmt die nächste Suite eine mit trialDays 10 als Standard-App.
  await disconnect();
});

describe('Anfrage-Schlüssel je App', () => {
  const context = (slug: string, key: string | undefined) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ params: { slug }, headers: key === undefined ? {} : { 'x-inquiry-key': key }, ip: '203.0.113.1' }),
      }),
    }) as never;
  const guard = new AppInquiryKeyGuard(keys);

  it('lässt nur den Schlüssel DIESER App herein; falsch, fremd, fehlend und rotiert sind abgelehnt', async () => {
    const a = await keys.rotate(SLUG_A, ADMIN, SOURCE);
    const b = await keys.rotate(SLUG_B, ADMIN, SOURCE);

    expect(await guard.canActivate(context(SLUG_A, a.key))).toBe(true);
    await expect(guard.canActivate(context(SLUG_A, b.key))).rejects.toBeInstanceOf(InquiryKeyError);
    await expect(guard.canActivate(context(SLUG_A, 'falsch'))).rejects.toBeInstanceOf(InquiryKeyError);
    await expect(guard.canActivate(context(SLUG_A, undefined))).rejects.toBeInstanceOf(InquiryKeyError);
    // Unbekannte App: dieselbe Antwort wie bei einem falschen Schlüssel.
    await expect(guard.canActivate(context('gibt-es-nicht', a.key))).rejects.toBeInstanceOf(InquiryKeyError);

    // In der Datenbank steht nur der Hash, nie der Klartext.
    const stored = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    expect(stored.inquiryKeyHash).not.toBeNull();
    expect(stored.inquiryKeyHash).not.toContain(a.key);

    // Rotation macht den alten Schlüssel sofort ungültig.
    const rotated = await keys.rotate(SLUG_A, ADMIN, SOURCE);
    await expect(guard.canActivate(context(SLUG_A, a.key))).rejects.toBeInstanceOf(InquiryKeyError);
    expect(await guard.canActivate(context(SLUG_A, rotated.key))).toBe(true);
  });

  it('weist eine abgeschaltete App ab, auch mit ihrem früheren Schlüssel', async () => {
    const slug = `${PREFIX}-off`;
    await prisma.app.create({ data: { slug, name: 'Aus', manifestText: '', manifestHash: '', demoEnabled: true, trialDays: 14 } });
    const { key } = await keys.rotate(slug, ADMIN, SOURCE);
    await prisma.app.update({ where: { slug }, data: { active: false } });
    await expect(guard.canActivate(context(slug, key))).rejects.toBeInstanceOf(InquiryKeyError);
  });
});

describe('Öffentliche Anfrage je App', () => {
  it('lehnt die Demo einer App mit abgeschalteter Demo ab — nichts angelegt', async () => {
    const { pub, box } = build();
    const email = newAddress();
    await expect(pub.inquiry(SLUG_B, { inquiryKind: 'demo', email }, SOURCE)).rejects.toMatchObject({
      errorCode: 'demo_disabled',
    });
    expect(await prisma.company.count({ where: { contactEmailIdx: companyContactEmailIndex(email) } })).toBe(0);
    expect(box.demos).toEqual([]);
  });

  it('Demo: Zugangsmail sofort mit dem Absender der App, Abo in Phase demo', async () => {
    const { pub, box } = build();
    const email = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'demo', email }, SOURCE);
    expect(box.demos).toEqual([{ email, appSlug: SLUG_A }]);
    const sub = await subscriptionOf((await companyOf(email)).id, SLUG_A);
    expect(sub.phase).toBe('demo');
    expect(sub.registrationKind).toBe('demo');
  });

  it('bekannte Organisation bucht eine zweite App: das Abo hängt erst nach dem Klick an, keine zweite Organisation; je App ein eigenes Kontingent', async () => {
    const { pub, box, registration } = build();
    const email = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Mehrere`, ...TERMS }, SOURCE);
    await pub.inquiry(SLUG_B, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Mehrere`, ...TERMS }, SOURCE);

    expect(await prisma.company.count({ where: { contactEmailIdx: companyContactEmailIndex(email) } })).toBe(1);
    const company = await companyOf(email);
    // Die Adresse war bekannt: Eine fremde Eingabe hängt nichts an die Organisation, bevor das Postfach bestätigt hat.
    const before = await prisma.subscription.findMany({ where: { companyId: company.id }, include: { app: true } });
    expect(before.map((x) => x.app.slug)).toEqual([SLUG_A]);
    expect(await prisma.emailConfirmation.count({ where: { companyId: company.id, kind: 'attach_subscription' } })).toBe(1);
    // Beide Links gingen hinaus (Kontingent je App, nicht je Adresse).
    expect(box.confirmations.map((c) => c.appSlug).sort()).toEqual([SLUG_A, SLUG_B]);

    const result = await registration.confirm(tokenOf(box.confirmations.find((c) => c.appSlug === SLUG_B)!.link), SOURCE);
    expect(result.kind).not.toBe('invalid');
    const after = await prisma.subscription.findMany({ where: { companyId: company.id }, include: { app: true } });
    expect(after.map((x) => x.app.slug).sort()).toEqual([SLUG_A, SLUG_B]);
    expect(after.find((x) => x.app.slug === SLUG_B)?.confirmedAt).not.toBeNull();
    expect(await prisma.emailConfirmation.count({ where: { companyId: company.id } })).toBe(0);
    // Der Link gilt einmal.
    expect(await registration.confirm(tokenOf(box.confirmations.find((c) => c.appSlug === SLUG_B)!.link), SOURCE)).toEqual({ kind: 'invalid' });
  });

  it('legt für dieselbe App kein zweites Abo an und antwortet unverändert', async () => {
    const { pub } = build();
    const email = newAddress();
    const dto = { inquiryKind: 'paid' as const, email, name: 'Lena', company: `${PREFIX} Doppelt`, ...TERMS };
    const first = await pub.inquiry(SLUG_A, dto, SOURCE);
    const second = await pub.inquiry(SLUG_A, dto, SOURCE);
    expect(second).toEqual(first);
    const company = await companyOf(email);
    expect(await prisma.subscription.count({ where: { companyId: company.id } })).toBe(1);
  });
});

describe('Bestätigung (Double-Opt-in)', () => {
  it('vor der Bestätigung entsteht nichts: kein Zugang, keine Instanz; das Abo wartet auf Bestätigung', async () => {
    const { pub } = build();
    const email = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Offen`, ...TERMS }, SOURCE);
    const company = await companyOf(email);
    const sub = await subscriptionOf(company.id, SLUG_A);
    expect(sub.confirmTokenHash).not.toBeNull();
    expect(sub.confirmedAt).toBeNull();
    expect(sub.instance).toBeNull();
    expect(await prisma.intakeAccess.count({ where: { companyId: company.id } })).toBe(0);
  });

  it('der Link gilt genau einmal, gehasht gespeichert', async () => {
    const { env, subscriptionId } = await through('trial', newAddress());
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
    expect(sub.confirmedAt).not.toBeNull();
    expect(sub.confirmTokenHash).toBeNull();
    const link = env.box.confirmations[0]!.link;
    expect(await env.registration.confirm(tokenOf(link), SOURCE)).toEqual({ kind: 'invalid' });
  });

  it('zwei gleichzeitige Klicks lösen genau einmal ein', async () => {
    const { pub, registration, box } = build();
    const email = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Klick`, ...TERMS }, SOURCE);
    const token = tokenOf(box.confirmations[0]!.link);
    const results = await Promise.all([registration.confirm(token, SOURCE), registration.confirm(token, SOURCE)]);
    expect(results.filter((r) => r.kind === 'form')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'invalid')).toHaveLength(1);
  });

  it('ist das Kontingent erschöpft, bleibt der letzte gültige Link gültig (kein Entwerten durch Fremde)', async () => {
    const { pub, registration, box } = build();
    const email = newAddress();
    const dto = { inquiryKind: 'trial' as const, email, name: 'Lena', company: `${PREFIX} Kontingent`, ...TERMS };
    for (let i = 0; i < 4; i += 1) await pub.inquiry(SLUG_A, dto, SOURCE);

    expect(box.confirmations).toHaveLength(2);
    expect(await registration.confirm(tokenOf(box.confirmations[0]!.link), SOURCE)).toEqual({ kind: 'invalid' });
    expect((await registration.confirm(tokenOf(box.confirmations[1]!.link), SOURCE)).kind).toBe('form');
  });

  it('ein abgelaufener Link gilt nicht', async () => {
    const { pub, registration, box } = build();
    const email = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Alt`, ...TERMS }, SOURCE);
    const company = await companyOf(email);
    await prisma.subscription.updateMany({
      where: { companyId: company.id },
      data: { confirmTokenExpiresAt: new Date(Date.now() - 1000) },
    });
    expect(await registration.confirm(tokenOf(box.confirmations[0]!.link), SOURCE)).toEqual({ kind: 'invalid' });
    // Die Aufgabe „Bestätigung ausstehend" meldet es.
    const { tasks } = await confirmationPending.collect(context());
    expect(tasks.some((t) => t.company?.id === company.id && t.kind === 'confirmation_pending')).toBe(true);
  });

  it('der Aufruf der Seite (GET, etwa durch einen Mailscanner) löst nichts ein', async () => {
    const { pub, registration, box } = build();
    const email = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Scanner`, ...TERMS }, SOURCE);
    const token = tokenOf(box.confirmations[0]!.link);
    let status = 0;
    const res = { status: (n: number) => ((status = n), res), type: () => res, setHeader: () => res, send: () => res };
    new RegistrationPublicController(registration).confirmationPage(token, res as never);
    expect(status).toBe(200);
    const sub = await subscriptionOf((await companyOf(email)).id, SLUG_A);
    expect(sub.confirmedAt).toBeNull();
    expect(sub.confirmTokenHash).not.toBeNull();
    expect((await registration.confirm(token, SOURCE)).kind).toBe('form');
  });

  it('Weg 2 ist begrenzt: nicht zweimal binnen zehn Minuten und höchstens fünfmal am Tag', async () => {
    const { registration } = build();
    const company = await prisma.company.create({ data: { name: `${PREFIX} Flut`, contactEmail: newAddress() } });
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    const sub = await prisma.subscription.create({ data: { companyId: company.id, appId: app.id, phase: 'demo' } });

    await registration.requestConfirmation(sub.id, ADMIN, SOURCE);
    await expect(registration.requestConfirmation(sub.id, ADMIN, SOURCE)).rejects.toBeInstanceOf(ConfirmationThrottledError);

    // Zwei gleichzeitige Aufrufe: genau einer kommt durch.
    const racing = await prisma.subscription.create({
      data: { companyId: (await prisma.company.create({ data: { name: `${PREFIX} Flut3`, contactEmail: newAddress() } })).id, appId: app.id, phase: 'demo' },
    });
    const both = await Promise.allSettled([
      registration.requestConfirmation(racing.id, ADMIN, SOURCE),
      registration.requestConfirmation(racing.id, ADMIN, SOURCE),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ConfirmationThrottledError);

    // Tagesgrenze: fünf Einträge von vor einer Stunde (das Audit-Log ist append-only, die Zeit lässt sich nicht
    // zurückdrehen) — der Abstand ist gewahrt, die Grenze nicht.
    const other = await prisma.subscription.create({
      data: { companyId: (await prisma.company.create({ data: { name: `${PREFIX} Flut2`, contactEmail: newAddress() } })).id, appId: app.id, phase: 'demo' },
    });
    await prisma.auditLog.createMany({
      data: Array.from({ length: 5 }, () => ({
        actor: 'sam',
        action: 'registration.confirmation_requested',
        objectType: 'Subscription',
        objectId: other.id,
        timestamp: new Date(Date.now() - 3_600_000),
      })),
    });
    await expect(registration.requestConfirmation(other.id, ADMIN, SOURCE)).rejects.toBeInstanceOf(ConfirmationThrottledError);
  });

  it('Weg 2: das Personal löst die Mail aus; das Abo wartet, bis der Kunde bestätigt', async () => {
    const { registration, box } = build();
    const email = newAddress();
    const company = await prisma.company.create({ data: { name: `${PREFIX} Weg2`, contactEmail: email } });
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    const sub = await prisma.subscription.create({ data: { companyId: company.id, appId: app.id, phase: 'demo' } });

    expect(await registration.requestConfirmation(sub.id, ADMIN, SOURCE)).toEqual({ sent: true, email });
    const waiting = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
    expect(waiting.confirmTokenHash).not.toBeNull();
    expect(waiting.phase).toBe('demo');
    expect(waiting.registrationKind).toBe('demo');

    const confirmed = await registration.confirm(tokenOf(box.confirmations[0]!.link), SOURCE);
    expect(confirmed).toEqual({ kind: 'demo', sent: true });
    expect(box.demos).toEqual([{ email, appSlug: SLUG_A }]);
    const done = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
    expect(done.confirmTokenHash).toBeNull();
    expect(done.confirmedAt).not.toBeNull();
    // Ein zweites Auslösen nach der Bestätigung ist nicht möglich.
    await expect(registration.requestConfirmation(sub.id, ADMIN, SOURCE)).rejects.toMatchObject({
      errorCode: 'confirmation_not_possible',
    });
  });
});

describe('Kontingent bei gleichzeitigen Anfragen', () => {
  it('zehn parallele Demo-Anfragen derselben Adresse: genau eine Mail, genau eine Versandzeile', async () => {
    const { pub, box } = build();
    const email = newAddress();
    const company = await prisma.company.create({ data: { name: `${PREFIX} Parallel`, contactEmail: email } });
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    await prisma.subscription.create({ data: { companyId: company.id, appId: app.id, phase: 'demo', registrationKind: 'demo' } });

    await Promise.all(Array.from({ length: 10 }, () => pub.inquiry(SLUG_A, { inquiryKind: 'demo', email }, SOURCE)));

    expect(box.demos).toHaveLength(1);
    expect(await prisma.mailDelivery.count({ where: { companyId: company.id, appId: app.id } })).toBe(1);
  });
});

describe('Zugänge und Einladung je Abo', () => {
  it('ein neuer Erfassungslink für App B zieht den offenen Link für App A nicht zurück', async () => {
    const { accesses } = build();
    const company = await prisma.company.create({ data: { name: `${PREFIX} ZweiApps`, contactEmail: newAddress() } });
    const [a, b] = await Promise.all(
      [SLUG_A, SLUG_B].map(async (slug) => {
        const app = await prisma.app.findUniqueOrThrow({ where: { slug } });
        return prisma.subscription.create({ data: { companyId: company.id, appId: app.id, phase: 'inquiry' } });
      }),
    );
    await accesses.create(company.id, 'sam', null, new Date(), undefined, a!.id);
    await accesses.create(company.id, 'sam', null, new Date(), undefined, b!.id);
    const open = await prisma.intakeAccess.findMany({ where: { companyId: company.id, revokedAt: null } });
    expect(open.map((x) => x.subscriptionId).sort()).toEqual([a!.id, b!.id].sort());
    // Ein zweiter Link für dieselbe App ersetzt den ersten.
    await accesses.create(company.id, 'sam', null, new Date(), undefined, a!.id);
    expect(await prisma.intakeAccess.count({ where: { companyId: company.id, revokedAt: null } })).toBe(2);
  });

  it('die automatische Einladung geht nur an eine bestätigte Adresse', async () => {
    const email = newAddress();
    const { env, subscriptionId, intakeToken } = await through('trial', email);
    await env.intake.save(intakeToken, form(email), SOURCE);
    await waitUntil(async () => {
      const row = await prisma.instance.findUnique({ where: { subscriptionId } });
      return row?.status === 'active' && env.box.setupLinks.length === 1;
    }, 'Instanz aktiv und erste Einladung');
    const instance = await prisma.instance.findUniqueOrThrow({ where: { subscriptionId } });
    const invite = (env.provisioning as unknown as { inviteWhenActive(id: string): Promise<void> }).inviteWhenActive.bind(
      env.provisioning,
    );
    await prisma.subscription.update({ where: { id: subscriptionId }, data: { confirmedAt: null } });
    await invite(instance.id);
    expect(env.box.setupLinks).toHaveLength(1);
    await prisma.subscription.update({ where: { id: subscriptionId }, data: { confirmedAt: new Date() } });
    await invite(instance.id);
    expect(env.box.setupLinks).toHaveLength(2);
  });
});

describe('Obergrenzen gegen Missbrauch', () => {
  it('je App und Domäne höchstens drei Mails am Tag, auch von verschiedenen Adressen', async () => {
    const { pub, box } = build();
    const domain = `${randomUUID().slice(0, 8)}.example`;
    for (let i = 0; i < 5; i += 1) {
      await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email: `${PREFIX}-${i}@${domain}`, name: 'Lena', company: `${PREFIX} Catchall ${i}`, ...TERMS }, SOURCE);
    }
    expect(box.confirmations).toHaveLength(3);
    // Subdomain und Schreibvariante derselben Domäne zählen mit (registrierbare Domain, Großschreibung, Schlusspunkt).
    for (const variant of [`sub.${domain}`, domain.toUpperCase()]) {
      await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email: `${PREFIX}-v@${variant}`, name: 'Lena', company: `${PREFIX} Variante ${variant}`, ...TERMS }, SOURCE);
    }
    expect(box.confirmations).toHaveLength(3);
    // Eine andere App hat ihr eigenes Kontingent.
    await pub.inquiry(SLUG_B, { inquiryKind: 'trial', email: `${PREFIX}-x@${domain}`, name: 'Lena', company: `${PREFIX} Catchall x`, ...TERMS }, SOURCE);
    expect(box.confirmations).toHaveLength(4);
  });

  it('hat eine Adresse der Domäne bestätigt, sperren weitere unbestätigte Adressen die Domäne nicht', async () => {
    const { pub, registration, box } = build();
    const domain = `${randomUUID().slice(0, 8)}.example`;
    const ask = (i: number) =>
      pub.inquiry(SLUG_A, { inquiryKind: 'trial', email: `${PREFIX}-b${i}@${domain}`, name: 'Lena', company: `${PREFIX} Bestaetigt ${i}`, ...TERMS }, SOURCE);
    for (let i = 0; i < 3; i += 1) await ask(i);
    await ask(3);
    expect(box.confirmations).toHaveLength(3);

    expect((await registration.confirm(tokenOf(box.confirmations[0]!.link), SOURCE)).kind).toBe('form');
    await ask(4);
    expect(box.confirmations).toHaveLength(4);
  });

  it('die Ausnahme einer bestätigten Domäne gilt nur 30 Tage', async () => {
    const { pub, registration, box } = build();
    const domain = `${randomUUID().slice(0, 8)}.example`;
    const ask = (i: number) =>
      pub.inquiry(SLUG_A, { inquiryKind: 'trial', email: `${PREFIX}-t${i}@${domain}`, name: 'Lena', company: `${PREFIX} Alt ${i}`, ...TERMS }, SOURCE);
    await ask(0);
    await registration.confirm(tokenOf(box.confirmations[0]!.link), SOURCE);
    for (let i = 1; i <= 3; i += 1) await ask(i);
    expect(box.confirmations).toHaveLength(4);

    // 31 Tage später: die markierten Zeilen sind alt, die Domäne ist wieder gedeckelt (die drei jüngsten zählen).
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    await prisma.mailDelivery.updateMany({
      where: { quotaDomainHash: `ok:${domainQuotaKey(app.id, domain)!}` },
      data: { createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) },
    });
    await ask(4);
    expect(box.confirmations).toHaveLength(4);
  });

  it('die Bestätigung hebt nur das Limit der EIGENEN Domäne auf, nicht das einer fremden', async () => {
    const { pub, registration, box } = build();
    const own = newAddress();
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email: own, name: 'Lena', company: `${PREFIX} Eigen`, ...TERMS }, SOURCE);
    const company = await companyOf(own);
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    // Drei Zeilen einer fremden Domäne V, die an derselben Organisation hängen (etwa nach geänderter Kontaktadresse).
    const foreign = `${randomUUID().slice(0, 8)}.example`;
    const foreignKey = domainQuotaKey(app.id, foreign)!;
    await prisma.mailDelivery.createMany({
      data: Array.from({ length: 3 }, (_, i) => ({
        companyId: company.id,
        appId: app.id,
        recipientAddress: `${PREFIX}-fremd${i}@${foreign}`,
        channel: 'transactional' as const,
        subject: 'Fremdzeile',
        contentSnapshot: 'Fremdzeile',
        quotaDomainHash: foreignKey,
      })),
    });

    expect((await registration.confirm(tokenOf(box.confirmations[0]!.link), SOURCE)).kind).toBe('form');

    const ownDomain = domainQuotaKey(app.id, own.split('@')[1]!)!;
    expect(await prisma.mailDelivery.count({ where: { quotaDomainHash: `ok:${ownDomain}` } })).toBe(1);
    expect(await prisma.mailDelivery.count({ where: { quotaDomainHash: `ok:${foreignKey}` } })).toBe(0);
    // Die fremde Domäne bleibt gedeckelt: eine weitere Anfrage bekommt keine Mail.
    await pub.inquiry(SLUG_A, { inquiryKind: 'trial', email: `${PREFIX}-neu@${foreign}`, name: 'Lena', company: `${PREFIX} Neu`, ...TERMS }, SOURCE);
    expect(box.confirmations).toHaveLength(1);
  });

  it('beim automatischen Anlegen laufen die Anbieter-Aufrufe nie unter der Sperre der Tagesgrenze', async () => {
    const app = await prisma.app.create({
      data: { slug: `${PREFIX}-lock`, name: 'Lock', manifestText: '', manifestHash: '', demoEnabled: true, trialDays: 10 },
    });
    const env = build();
    const c = await prisma.company.create({ data: { name: `${PREFIX} Sperre`, contactEmail: newAddress() } });
    const sub = await prisma.subscription.create({ data: { companyId: c.id, appId: app.id, phase: 'trial', registrationKind: 'trial' } });
    const acquirable: boolean[] = [];
    const real = (env.instances as unknown as { isTaken(s: string, a: string): Promise<boolean> }).isTaken.bind(env.instances);
    (env.instances as unknown as { isTaken: (s: string, a: string) => Promise<boolean> }).isTaken = async (subdomain, slug) => {
      // Eine fremde Verbindung kann die Sperre nur nehmen, wenn niemand sie hält.
      const [row] = await prisma.$transaction((tx) =>
        tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${'registration-instances:' + app.id})) AS ok`,
      );
      acquirable.push(row!.ok);
      return real(subdomain, slug);
    };
    await (env.registration as unknown as { provision(s: string, c: string, auto: boolean): Promise<void> }).provision(sub.id, c.id, true);
    expect(await prisma.instance.count({ where: { subscriptionId: sub.id } })).toBe(1);
    expect(acquirable.length).toBeGreaterThan(0);
    expect(acquirable.every(Boolean)).toBe(true);
  });

  it('die Tagesgrenze der automatischen Instanzen hält auch bei gleichzeitigen Anlagen', async () => {
    const app = await prisma.app.create({
      data: { slug: `${PREFIX}-cap2`, name: 'Cap2', manifestText: '', manifestHash: '', demoEnabled: true, trialDays: 10 },
    });
    for (let i = 0; i < AUTOMATIC_INSTANCES_PER_APP_PER_DAY - 1; i += 1) {
      const c = await prisma.company.create({ data: { name: `${PREFIX} Fast ${i}`, contactEmail: newAddress() } });
      const sub = await prisma.subscription.create({ data: { companyId: c.id, appId: app.id, phase: 'trial', registrationKind: 'trial' } });
      await prisma.instance.create({ data: { subscriptionId: sub.id, subdomain: `${PREFIX}-fast-${i}`, status: 'active' } });
    }
    const env = build();
    const subs = await Promise.all(
      [0, 1].map(async (i) => {
        const c = await prisma.company.create({ data: { name: `${PREFIX} Rennen ${i}`, contactEmail: newAddress() } });
        return prisma.subscription.create({ data: { companyId: c.id, appId: app.id, phase: 'trial', registrationKind: 'trial' } });
      }),
    );
    const provision = (env.registration as unknown as { provision(s: string, c: string, auto: boolean): Promise<void> }).provision.bind(
      env.registration,
    );
    await Promise.all(subs.map((sub) => provision(sub.id, sub.companyId, true)));
    expect(await prisma.instance.count({ where: { subscriptionId: { in: subs.map((x) => x.id) } } })).toBe(1);
  });

  it('die automatische Instanzanlage der Testphase ist je App und Tag begrenzt; darüber Notiz und Aufgabe', async () => {
    const app = await prisma.app.create({
      data: { slug: `${PREFIX}-cap`, name: 'Cap', manifestText: '', manifestHash: '', demoEnabled: true, trialDays: 10 },
    });
    for (let i = 0; i < AUTOMATIC_INSTANCES_PER_APP_PER_DAY; i += 1) {
      const c = await prisma.company.create({ data: { name: `${PREFIX} Voll ${i}`, contactEmail: newAddress() } });
      const sub = await prisma.subscription.create({ data: { companyId: c.id, appId: app.id, phase: 'trial', registrationKind: 'trial' } });
      await prisma.instance.create({ data: { subscriptionId: sub.id, subdomain: `${PREFIX}-voll-${i}`, status: 'active' } });
    }
    const email = newAddress();
    const env = build();
    await env.pub.inquiry(app.slug, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Zuviel`, ...TERMS }, SOURCE);
    const { companyId, subscriptionId, intakeToken } = await (async () => {
      const company = await companyOf(email);
      const confirmed = await env.registration.confirm(tokenOf(env.box.confirmations.at(-1)!.link), SOURCE);
      if (confirmed.kind !== 'form') throw new Error('keine Bestätigung');
      return { companyId: company.id, subscriptionId: (await subscriptionOf(company.id, app.slug)).id, intakeToken: confirmed.intakeToken };
    })();
    expect(await env.intake.save(intakeToken, form(email), SOURCE)).toEqual({ kind: 'saved' });

    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: { instance: true } });
    expect(sub.phase).toBe('trial');
    expect(sub.instance).toBeNull();
    const notes = await prisma.note.findMany({ where: { companyId, bySystem: true } });
    expect(notes.some((n) => n.text.includes('nicht automatisch anlegen'))).toBe(true);
    const { tasks } = await registrationNoInstance.collect(context());
    expect(tasks.some((t) => t.company?.id === companyId)).toBe(true);
  });
});

describe('Testphase Ende-zu-Ende', () => {
  it('bestätigt, Bogen abgeschickt: Testphase mit trialEndsAt, Instanz und Einladung', async () => {
    const email = newAddress();
    const { env, subscriptionId, intakeToken } = await through('trial', email);
    expect(await env.intake.save(intakeToken, form(email), SOURCE)).toEqual({ kind: 'saved' });

    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: { instance: true } });
    expect(sub.phase).toBe('trial');
    expect(sub.startedAt).not.toBeNull();
    expect(sub.trialEndsAt!.toISOString().slice(0, 10)).toBe(datePlusDays(today(), 10));
    expect(sub.awaitingApproval).toBe(false);
    expect(sub.instance).not.toBeNull();

    // Die Einladung geht automatisch hinaus, sobald der Aufbau fertig ist.
    await waitUntil(async () => {
      const instance = await prisma.instance.findUniqueOrThrow({ where: { subscriptionId } });
      return instance.status === 'active' && env.box.setupLinks.length === 1;
    }, 'Instanz aktiv und Einladung versendet');
    expect(env.box.setupLinks).toEqual([email]);
  });

  it('ohne Bestätigung gibt es keinen Zugang zum Bogen: nichts löst die Testphase aus', async () => {
    const env = build();
    const email = newAddress();
    await env.pub.inquiry(SLUG_A, { inquiryKind: 'trial', email, name: 'Lena', company: `${PREFIX} Unbestätigt`, ...TERMS }, SOURCE);
    const sub = await subscriptionOf((await companyOf(email)).id, SLUG_A);
    await env.subscriptions.markAwaitingApproval(sub.id);
    expect(await env.subscriptions.startTrialFromRegistration(sub.id)).toBe('unchanged');
    const after = await subscriptionOf(sub.companyId, SLUG_A);
    expect(after.phase).toBe('inquiry');
    expect(after.instance).toBeNull();
  });
});

describe('Folgearbeit scheitert', () => {
  it('Anlage der Instanz scheitert: Phase steht, Notiz und Aufgabe „Instanz fehlt"', async () => {
    const email = newAddress();
    const run = build();
    run.instances.suggestion = async () => {
      throw new Error('Anbieter nicht erreichbar');
    };
    const { companyId, subscriptionId, intakeToken } = await through('trial', email, SLUG_A, run);
    expect(await run.intake.save(intakeToken, form(email), SOURCE)).toEqual({ kind: 'saved' });

    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: { instance: true } });
    expect(sub.phase).toBe('trial');
    expect(sub.instance).toBeNull();
    const notes = await prisma.note.findMany({ where: { companyId, bySystem: true } });
    expect(notes.some((n) => n.text.includes('nicht automatisch anlegen'))).toBe(true);
    const { tasks } = await registrationNoInstance.collect(context());
    expect(tasks.some((t) => t.company?.id === companyId && t.kind === 'registration_no_instance')).toBe(true);
  });

  it('Folgearbeit nach dem Bogen reißt ab: der Bogen steht, die Organisation trägt eine Notiz', async () => {
    const email = newAddress();
    const run = build();
    run.subscriptions.startTrialFromRegistration = async () => {
      throw new Error('Datenbank kurz weg');
    };
    const { companyId, intakeToken } = await through('trial', email, SLUG_A, run);
    expect(await run.intake.save(intakeToken, form(email), SOURCE)).toEqual({ kind: 'saved' });
    const notes = await prisma.note.findMany({ where: { companyId, bySystem: true } });
    expect(notes.some((n) => n.text.includes('Folgearbeit'))).toBe(true);
  });
});

describe('Zahlende Buchung', () => {
  it('verlangt AGB und AVV; danach wartet sie auf die Freigabe, ohne Instanz, mit Aufgabe „Registrierung prüfen"', async () => {
    const email = newAddress();
    const { env, companyId, subscriptionId, intakeToken } = await through('paid', email);

    const incomplete = await env.intake.save(intakeToken, form(email), SOURCE);
    expect(incomplete).toMatchObject({ kind: 'incomplete' });
    expect((incomplete as { error: { field: string }[] }).error.map((e) => e.field)).toEqual(['terms', 'dpa']);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } })).toMatchObject({ awaitingApproval: false });

    expect(await env.intake.save(intakeToken, form(email, { terms: 'ja', dpa: 'ja' }), SOURCE)).toEqual({ kind: 'saved' });
    const sub = await subscriptionOf(companyId, SLUG_A);
    expect(sub.phase).toBe('inquiry');
    expect(sub.awaitingApproval).toBe(true);
    expect(sub.instance).toBeNull();

    const { tasks } = await registrationReview.collect(context());
    const mine = tasks.filter((t) => t.company?.id === companyId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.title).toContain('Registrierung prüfen');
    expect(mine[0]).toMatchObject({ subscriptionId, appSlug: SLUG_A });
  });

  async function awaiting() {
    const email = newAddress();
    const run = await through('paid', email);
    await run.env.intake.save(run.intakeToken, form(email, { terms: 'ja', dpa: 'ja' }), SOURCE);
    return { ...run, email };
  }

  it('Freigabe: genau einmal auch bei zwei gleichzeitigen Aufrufen — zahlend, Instanz, Einladung', async () => {
    const { env, subscriptionId } = await awaiting();
    const results = await Promise.allSettled([
      env.registration.approve(subscriptionId, ADMIN, SOURCE, 'stufe-a'),
      env.registration.approve(subscriptionId, ADMIN, SOURCE, 'stufe-a'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(NotAwaitingApprovalError);

    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: { instance: true } });
    expect(sub.phase).toBe('paying');
    expect(sub.priceTier).toBe('stufe-a');
    expect(sub.awaitingApproval).toBe(false);
    expect(sub.instance).not.toBeNull();
    expect(await prisma.instance.count({ where: { subscriptionId } })).toBe(1);
    await waitUntil(() => env.box.setupLinks.length === 1, 'Einladung versendet');
    // Nach der Freigabe ist die Aufgabe weg.
    const { tasks } = await registrationReview.collect(context());
    expect(tasks.some((t) => t.company?.id === sub.companyId)).toBe(false);
  });

  it('Freigabe ohne Preisstufe: 422, der Zustand bleibt unverändert; mit Stufe einer fremden App: abgelehnt', async () => {
    const { env, subscriptionId } = await awaiting();
    await expect(env.registration.approve(subscriptionId, ADMIN, SOURCE)).rejects.toMatchObject({
      errorCode: 'price_tier_required',
      status: 422,
    });
    // `nur-b` gibt es nur in App B, das Abo gehört zu App A.
    await expect(env.registration.approve(subscriptionId, ADMIN, SOURCE, 'nur-b')).rejects.toMatchObject({
      errorCode: 'price_tier_unknown',
    });
    await expect(env.registration.approve(subscriptionId, ADMIN, SOURCE, 'gibt-es-nicht')).rejects.toMatchObject({
      errorCode: 'price_tier_unknown',
    });
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: { instance: true } });
    expect(sub).toMatchObject({ phase: 'inquiry', awaitingApproval: true, priceTier: null, startedAt: null });
    expect(sub.instance).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: AUDIT_ACTION.registrationApproved, objectId: subscriptionId } })).toBe(0);
    // Eine am Abo stehende, inzwischen archivierte Stufe reicht nicht.
    const appA = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG_A } });
    await prisma.priceTier.create({
      data: { appId: appA.id, key: 'archiv-a', label: 'Archiv', monthlyCent: 1, halfYearlyCent: 5, yearlyCent: 10, setupCent: 0, sortOrder: 5, archivedAt: new Date() },
    });
    await prisma.subscription.update({ where: { id: subscriptionId }, data: { priceTier: 'archiv-a' } });
    await expect(env.registration.approve(subscriptionId, ADMIN, SOURCE)).rejects.toMatchObject({ errorCode: 'price_tier_required' });
    await prisma.subscription.update({ where: { id: subscriptionId }, data: { priceTier: null } });
    // Eine passende Stufe geht danach noch.
    await env.registration.approve(subscriptionId, ADMIN, SOURCE, 'stufe-a');
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } })).phase).toBe('paying');
  });

  it('solange sie wartet, umgehen weder ein Phasenwechsel von Hand noch eine Instanz die Freigabe', async () => {
    const { env, subscriptionId, companyId } = await awaiting();
    await expect(
      env.subscriptions.update(subscriptionId, { phase: 'paying' } as never, ADMIN, SOURCE),
    ).rejects.toBeInstanceOf(AwaitingApprovalError);
    await expect(env.instances.createPreview(subscriptionId, `${PREFIX}-umweg`, ADMIN)).rejects.toBeInstanceOf(AwaitingApprovalError);
    await expect(env.instances.create(subscriptionId, `${PREFIX}-umweg`, ADMIN)).rejects.toBeInstanceOf(AwaitingApprovalError);
    const sub = await subscriptionOf(companyId, SLUG_A);
    expect(sub.phase).toBe('inquiry');
    expect(sub.awaitingApproval).toBe(true);
    expect(sub.instance).toBeNull();
  });

  it('Absage: Phase beendet, Absage-Mail, keine Instanz; eine spätere Freigabe geht nicht mehr', async () => {
    const { env, subscriptionId, email } = await awaiting();
    // Vor der Entscheidung: der Zustimmungsnachweis zur Anfrage und die im Bogen angenommenen Bedingungen.
    const info = await env.registration.detail(subscriptionId);
    expect(info).toMatchObject({ subscriptionId, appSlug: SLUG_A });
    expect(info.terms).not.toBeNull();
    expect(info.paidTerms?.accepted).toHaveLength(2);
    await env.registration.reject(subscriptionId, ADMIN, SOURCE, 'Kein passender Zuschnitt');
    // Die Begründung steht nur im Audit-Eintrag, nicht in der Mail oder Notiz.
    const entry = await prisma.auditLog.findFirstOrThrow({ where: { action: AUDIT_ACTION.registrationRejected, objectId: subscriptionId } });
    expect(JSON.stringify(entry.afterValue)).toContain('Kein passender Zuschnitt');
    const company = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, select: { companyId: true } });
    expect((await prisma.note.findMany({ where: { companyId: company.companyId } })).some((n) => n.text.includes('Zuschnitt'))).toBe(false);
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, include: { instance: true } });
    expect(sub.phase).toBe('ended');
    expect(sub.awaitingApproval).toBe(false);
    expect(sub.endedAt).not.toBeNull();
    expect(sub.instance).toBeNull();
    expect(env.box.rejections).toEqual([email]);
    // Die Absage steht im Mail-Protokoll: Betreff und gerenderter Text aus dem Versand, mit App.
    const logged = await prisma.mailDelivery.findMany({ where: { companyId: company.companyId } });
    const absage = logged.filter((m) => m.subject === 'Zu eurer Buchung');
    expect(absage).toHaveLength(1);
    expect(absage[0]).toMatchObject({ deliveryStatus: 'sent', contentSnapshot: 'Absage (Prüfsnapshot)', channel: 'transactional' });
    expect(absage[0]!.appId).not.toBeNull();
    await expect(env.registration.approve(subscriptionId, ADMIN, SOURCE)).rejects.toBeInstanceOf(NotAwaitingApprovalError);
  });

  it('Detail der Registrierung: Nachricht der Kundschaft und Zustimmungsnachweis (Version, Wortlaut, Zeitpunkt)', async () => {
    const env = build();
    const email = newAddress();
    await env.pub.inquiry(SLUG_A, { inquiryKind: 'paid', email, name: 'Lena', company: `${PREFIX} Detail`, message: 'Bitte ein Angebot', ...TERMS }, SOURCE);
    const sub = await subscriptionOf((await companyOf(email)).id, SLUG_A);

    const info = await env.registration.detail(sub.id);
    expect(info).toMatchObject({
      subscriptionId: sub.id,
      appSlug: SLUG_A,
      message: 'Bitte ein Angebot',
      terms: { version: TERMS.termsVersion, wording: TERMS.termsWording },
      paidTerms: null,
    });
    expect(info.terms?.acceptedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await expect(env.registration.detail('00000000-0000-4000-8000-000000000000')).rejects.toBeDefined();
  });

  it('eine Freigabe ohne wartende Buchung wird abgewiesen', async () => {
    const env = build();
    const email = newAddress();
    await env.pub.inquiry(SLUG_A, { inquiryKind: 'paid', email, name: 'Lena', company: `${PREFIX} Früh`, ...TERMS }, SOURCE);
    const sub = await subscriptionOf((await companyOf(email)).id, SLUG_A);
    await expect(env.registration.approve(sub.id, ADMIN, SOURCE)).rejects.toBeInstanceOf(NotAwaitingApprovalError);
  });
});

describe('Nie befreit', () => {
  it('keiner der Wege setzt exempt', async () => {
    expect(await prisma.subscription.count({ where: { phase: 'exempt', app: { slug: { in: [SLUG_A, SLUG_B] } } } })).toBe(0);
  });

  it('der Absage geht eine Mail-Panne nicht voraus: scheitert die Absage-Mail, steht die Absage trotzdem', async () => {
    const email = newAddress();
    const run = await through('paid', email);
    await run.env.intake.save(run.intakeToken, form(email, { terms: 'ja', dpa: 'ja' }), SOURCE);
    // Eine Registrierung, deren Absage-Mail scheitert (eigener Dienst mit kaputter Post).
    const broken = build();
    (broken.registration as unknown as { mail: { sendRegistrationRejected: () => Promise<void> } }).mail.sendRegistrationRejected =
      async () => {
        throw new MailSendError();
      };
    await broken.registration.reject(run.subscriptionId, ADMIN, SOURCE);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: run.subscriptionId } })).phase).toBe('ended');
  });
});
