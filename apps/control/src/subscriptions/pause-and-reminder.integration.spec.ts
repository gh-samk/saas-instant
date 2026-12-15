import type { ConfigService } from '@nestjs/config';
import { datePlusDays, today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { PaymentService } from '../invoices/payment.service';
import { MailLogService } from '../mail/mail-log.service';
import { MailNotFoundError } from '../mail/mail-log.errors';
import type { MailService } from '../mail/mail.service';
import { ScheduleService } from '../schedule/schedule.service';
import {
  cleanUp,
  createCompany,
  day,
  disconnect,
  newPrefix,
  prisma,
} from '../test-support/company-provisioning';
import { truncateAuditLog, truncateInvoices } from '../test-support/gobd-cleanup';
import { ProviderMock, mockProvisioner, registryOf } from '../test-support/provider-mock';
import { pauseFailed } from '../tasks/sources/pause-failed.source';
import { performStatusChange } from '../companies/status-change';
import { PauseService } from './pause.service';
import { SubscriptionService } from './subscription.service';
import { TrialReminderService } from './trial-reminder.service';

/**
 * Phase `paused` und Erinnerungen vor Ende der Testphase gegen eine echte Datenbank:
 * Pause nach 14 Tagen Überfälligkeit samt Instanzstopp, Aufhebung nach der Zahlung, keine automatische Aufhebung einer
 * Pause von Hand, Erinnerungen genau einmal je Frist, Verlängerung setzt sie zurück, Mail-Protokoll mit Maskierung.
 */

jest.setTimeout(60_000);

const PREFIX = newPrefix('pause');
const actor = { userId: null, actor: 'schedule-test' };
const audit = new AuditService(prisma);
const config = { get: (_k: string, d?: string) => d } as unknown as ConfigService;
let mock: ProviderMock;
let sent: { email: string; subject: string; text: string }[];

function mailer(fail = false): MailService {
  return {
    trialReminderContent: (name: string, end: string, left: number, slug?: string) => ({
      subject: `Ihre Testphase endet in ${left} Tag(en)`,
      text: `Hallo ${name}, Ende ${end} (${slug}). https://app.example.com/confirm/geheim123?token=abc`,
    }),
    sendTrialReminder: async (email: string, content: { subject: string; text: string }) => {
      if (fail) throw new Error('Relay weg');
      sent.push({ email, ...content });
    },
  } as unknown as MailService;
}

let pausedMails: { email: string; subject: string }[];
const setupLinkMails = jest.fn();
const pauseMailer = {
  sendSetupLink: setupLinkMails,
  pausedContent: (name: string, slug?: string) => ({ subject: `Pausiert (${slug})`, text: `Hallo ${name}` }),
  sendPausedNotice: async (email: string, content: { subject: string }) => {
    pausedMails.push({ email, subject: content.subject });
  },
} as unknown as MailService;
const pauseService = (provisioner = mockProvisioner(mock)) => new PauseService(prisma, audit, registryOf(provisioner), pauseMailer);

/** Eine zahlende Organisation mit laufender Instanz und einer seit `overdueDays` überfälligen Rechnung. */
async function payingWithInvoice(label: string, overdueDays: number, options: { status?: 'sent' | 'finalized'; reminded?: boolean } = {}) {
  const company = await createCompany(PREFIX, { status: 'paying', priceTier: 'stufe1', contactEmail: `${label}@example.com` });
  const subscription = await prisma.subscription.findUniqueOrThrow({ where: { id: company.subscriptionId } });
  const application = mock.setUp(`instance-${label}`, `${label}-${PREFIX}.example.com`, 'running');
  const instance = await prisma.instance.create({
    data: { subscriptionId: company.subscriptionId, subdomain: `${label}-${PREFIX}`, status: 'active', providerRef: application.uuid },
  });
  const due = toDate(datePlusDays(today(), -overdueDays));
  const invoice = await prisma.invoice.create({
    data: {
      companyId: company.id,
      subscriptionId: company.subscriptionId,
      invoiceNumber: `${PREFIX}-${label}`,
      invoiceDate: due,
      servicePeriodFrom: due,
      servicePeriodUntil: due,
      dueDate: due,
      status: options.status ?? 'sent',
      finalizedAt: new Date(),
      recipientName: `${PREFIX} Empfänger`,
      recipientAddress: 'Musterstraße 1',
      issuerCompanyName: 'Aussteller GmbH',
      issuerAddress: 'Ausstellerweg 2',
      lines: {
        create: [
          { label: 'Abo', quantity: 1, unitPriceNet: 100, taxRate: 19, netAmount: 100, taxAmount: 19, grossAmount: 119, appId: subscription.appId },
        ],
      },
    },
  });
  // Die Zahlungserinnerung, die der Versand-Dienst im Audit-Log vermerkt.
  if (options.reminded !== false) {
    await prisma.auditLog.create({
      data: { actor: 'test', action: AUDIT_ACTION.invoicePaymentReminder, objectType: 'Invoice', objectId: invoice.id },
    });
  }
  return { company, subscription, instance, application, invoice };
}

const phaseOf = async (id: string) => (await prisma.subscription.findUniqueOrThrow({ where: { id } })).phase;
const statusOf = async (id: string) => (await prisma.instance.findUniqueOrThrow({ where: { id } })).status;

beforeEach(() => {
  mock = new ProviderMock();
  sent = [];
  pausedMails = [];
});

afterAll(async () => {
  await truncateInvoices(prisma);
  await truncateAuditLog(prisma);
  // Der Name ist verschlüsselt: im Speicher filtern.
  const own = (await prisma.company.findMany({ select: { id: true, name: true } })).filter((c) => c.name.startsWith(PREFIX));
  await prisma.mailDelivery.deleteMany({ where: { companyId: { in: own.map((c) => c.id) } } });
  await prisma.instance.deleteMany({ where: { subdomain: { contains: PREFIX } } });
  await cleanUp(PREFIX);
  await disconnect();
});

describe('Phase paused', () => {
  it('pausiert nach 14 Tagen Überfälligkeit, stoppt die Instanz und startet sie nach der Zahlung wieder', async () => {
    const a = await payingWithInvoice('p14', 14);
    const schedule = new ScheduleService(prisma, audit, config, pauseService());

    await schedule.runFrom(actor);
    expect(await phaseOf(a.subscription.id)).toBe('paused');
    expect(await statusOf(a.instance.id)).toBe('paused');
    expect(mock.stopped).toEqual([a.application.uuid]);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: a.subscription.id } })).pausedAutomatically).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: AUDIT_ACTION.instancePaused, objectId: a.instance.id } })).toBe(1);

    // Zweiter Lauf: nichts mehr zu tun.
    await schedule.runFrom(actor);
    expect(mock.stopped).toHaveLength(1);

    // Zahlung: zurück auf zahlend, Instanz startet.
    const payments = new PaymentService(prisma, audit, pauseService());
    await payments.note(a.invoice.id, today(), 11900, { userId: null, name: 'test' }, { ip: null, userAgent: null });
    expect(await phaseOf(a.subscription.id)).toBe('paying');
    expect(await statusOf(a.instance.id)).toBe('active');
    expect(mock.started).toEqual([a.application.uuid]);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: a.subscription.id } })).toMatchObject({ pausedAutomatically: false });
  });

  it.each([
    ['ein frisches Update', { updateState: 'running' as const, updateStartedAt: new Date() }],
    ['eine laufende Übernahme', { adoptingSince: new Date() }],
  ])('stoppt die Instanz nicht mitten in %s und holt es danach nach', async (_name, busy) => {
    const a = await payingWithInvoice(`busy${Math.abs(_name.length)}`, 15);
    await prisma.instance.update({ where: { id: a.instance.id }, data: busy });
    const schedule = new ScheduleService(prisma, audit, config, pauseService());

    await schedule.runFrom(actor);
    expect(mock.stopped).toEqual([]);
    expect(await statusOf(a.instance.id)).toBe('active');

    await prisma.instance.update({ where: { id: a.instance.id }, data: { updateState: 'idle', updateStartedAt: null, adoptingSince: null } });
    await pauseService().syncInstance(a.subscription.id, { userId: null, name: 'test' });
    expect(mock.stopped).toEqual([a.application.uuid]);
    expect(await statusOf(a.instance.id)).toBe('paused');
  });

  it('Wettlauf mit einer Zahlung: wurde die Rechnung zwischen Auswahl und Schreiben bezahlt, wird nicht pausiert', async () => {
    const a = await payingWithInvoice('wettlauf', 15);
    const [change] = (await pauseService().changes(a.company.id)).filter((c) => c.afterStatus === 'paused');
    expect(change).toBeDefined();

    // Die Zahlung ist da, bevor der Wechsel schreibt (Status direkt gesetzt: Rechnungen sind festgeschrieben, `status` darf wechseln).
    await prisma.invoice.update({ where: { id: a.invoice.id }, data: { status: 'paid', paidAmount: 119, paymentDate: toDate(today()) } });
    const result = await performStatusChange(prisma, audit, {
      companyId: change!.companyId,
      subscriptionId: change!.subscriptionId,
      fromStatus: change!.fromStatus,
      afterStatus: change!.afterStatus,
      action: AUDIT_ACTION.companyStatusAutomatic,
      trigger: 'schedule',
      actor: 'test',
      userId: null,
      introduction: 'Status automatisch gewechselt',
      extraData: change!.extraData,
      guard: change!.guard,
    });
    expect(result).toBe('unchanged');
    expect(await phaseOf(a.subscription.id)).toBe('paying');
    expect(mock.stopped).toEqual([]);
  });

  it('eine Pause lässt sich von Hand weder setzen noch aufheben; nach der Zahlung hebt sie sich selbst auf', async () => {
    const a = await payingWithInvoice('h3', 20);
    await new ScheduleService(prisma, audit, config, pauseService()).runFrom(actor);
    expect(await phaseOf(a.subscription.id)).toBe('paused');

    const subscriptions = new SubscriptionService(prisma, audit, {} as never, undefined, undefined, pauseService());
    const staff = { userId: null, name: 'test' };
    const source = { ip: null, userAgent: null };
    await expect(subscriptions.update(a.subscription.id, { phase: 'paying' }, staff, source)).rejects.toMatchObject({ errorCode: 'phase_transition_invalid', status: 422 });
    expect(await phaseOf(a.subscription.id)).toBe('paused');

    await prisma.invoice.update({ where: { id: a.invoice.id }, data: { status: 'paid', paidAmount: 119, paymentDate: toDate(today()) } });
    await expect(subscriptions.update(a.subscription.id, { phase: 'paying' }, staff, source)).rejects.toMatchObject({ errorCode: 'phase_transition_invalid' });
    await pauseService().resumeAfterPayment(a.company.id, staff, source);
    expect(await phaseOf(a.subscription.id)).toBe('paying');
    // Pause und Wiederaufnahme setzen die Instanz auf aktiv, schicken aber nie einen Einrichtungslink.
    expect(setupLinkMails).not.toHaveBeenCalled();
  });

  it('pausiert nur versendete und angemahnte Rechnungen: nur festgeschrieben oder ohne Erinnerung bleibt das Abo zahlend', async () => {
    const neverSent = await payingWithInvoice('nursperre', 20, { status: 'finalized' });
    const notReminded = await payingWithInvoice('ohnemahnung', 20, { reminded: false });
    await new ScheduleService(prisma, audit, config, pauseService()).runFrom(actor);
    expect(await phaseOf(neverSent.subscription.id)).toBe('paying');
    expect(await phaseOf(notReminded.subscription.id)).toBe('paying');
    expect(mock.stopped).toEqual([]);
  });

  it('schickt beim Pausieren eine Mitteilung an die Organisation, einmal je Pause', async () => {
    const a = await payingWithInvoice('mitteilung', 20);
    const schedule = new ScheduleService(prisma, audit, config, pauseService());
    await schedule.runFrom(actor);
    await schedule.runFrom(actor);
    expect(pausedMails.filter((m) => m.email === 'mitteilung@example.com')).toEqual([{ email: 'mitteilung@example.com', subject: expect.stringContaining('Pausiert') }]);
    expect(await phaseOf(a.subscription.id)).toBe('paused');
    const row = await prisma.mailDelivery.findFirstOrThrow({ where: { companyId: a.company.id } });
    expect(row.deliveryStatus).toBe('sent');
  });

  it('wurde das Abo während des Stoppens bezahlt, startet die Instanz sofort wieder', async () => {
    const a = await payingWithInvoice('zahlung-mitten', 20);
    const inner = mockProvisioner(mock);
    // Die Zahlung geht ein, während der Anbieter stoppt: das Abo ist danach wieder zahlend.
    const racing = Object.assign(Object.create(inner) as typeof inner, {
      stop: async (ref: string) => {
        await inner.stop(ref);
        await prisma.invoice.update({ where: { id: a.invoice.id }, data: { status: 'paid', paidAmount: 119, paymentDate: toDate(today()) } });
        await prisma.subscription.update({ where: { id: a.subscription.id }, data: { phase: 'paying', pausedAutomatically: false } });
      },
    });
    await prisma.subscription.update({ where: { id: a.subscription.id }, data: { phase: 'paused', pausedAutomatically: true } });
    await pauseService(racing).syncInstance(a.subscription.id, { userId: null, name: 'test' });
    expect(await statusOf(a.instance.id)).toBe('active');
    expect(mock.started).toEqual([a.application.uuid]);
  });

  it('pausiert noch nicht bei 13 Tagen', async () => {
    const a = await payingWithInvoice('p13', 13);
    await new ScheduleService(prisma, audit, config, pauseService()).runFrom(actor);
    expect(await phaseOf(a.subscription.id)).toBe('paying');
    expect(mock.stopped).toEqual([]);
  });

  it('eine Pause von Hand hebt der Zeitplan nicht auf', async () => {
    const a = await payingWithInvoice('hand', 1);
    await prisma.subscription.update({ where: { id: a.subscription.id }, data: { phase: 'paused', pausedAutomatically: false } });
    await new ScheduleService(prisma, audit, config, pauseService()).runFrom(actor);
    expect(await phaseOf(a.subscription.id)).toBe('paused');
  });

  it('scheitert das Stoppen, bleibt die Pause stehen, der Fehler steht im Audit-Log und die nächste Nacht wiederholt es', async () => {
    const a = await payingWithInvoice('fehler', 20);
    mock.failsAt = 'stopApplication';
    const schedule = new ScheduleService(prisma, audit, config, pauseService());
    await schedule.runFrom(actor);
    expect(await phaseOf(a.subscription.id)).toBe('paused');
    expect(await statusOf(a.instance.id)).toBe('active');
    expect(await prisma.auditLog.count({ where: { action: AUDIT_ACTION.instancePauseFailed, objectId: a.instance.id } })).toBeGreaterThanOrEqual(1);

    mock.failsAt = null;
    await schedule.runFrom(actor);
    expect(await statusOf(a.instance.id)).toBe('paused');
  });
});

describe('Aufgabe „Pausieren fehlgeschlagen“', () => {
  const collect = async () => (await pauseFailed.collect({ prisma, todayDay: today(), limit: 1000 } as never)).tasks;

  it('erscheint, wenn Abo und Instanz sich widersprechen, und verschwindet, wenn sie zusammenpassen', async () => {
    const a = await payingWithInvoice('aufg1', 1);
    expect((await collect()).map((t) => t.company?.id)).not.toContain(a.company.id);

    // Abo pausiert, Instanz läuft noch.
    await prisma.subscription.update({ where: { id: a.subscription.id }, data: { phase: 'paused' } });
    const task = (await collect()).find((t) => t.company?.id === a.company.id);
    expect(task).toMatchObject({ kind: 'pause_failed', urgency: 'high' });

    // Abo läuft wieder, Instanz steht noch.
    await prisma.subscription.update({ where: { id: a.subscription.id }, data: { phase: 'paying' } });
    await prisma.instance.update({ where: { id: a.instance.id }, data: { status: 'paused' } });
    expect((await collect()).map((t) => t.company?.id)).toContain(a.company.id);

    await prisma.instance.update({ where: { id: a.instance.id }, data: { status: 'active' } });
    expect((await collect()).map((t) => t.company?.id)).not.toContain(a.company.id);
  });
});

describe('Erinnerungen vor Ende der Testphase', () => {
  async function trial(label: string, daysLeft: number) {
    const company = await createCompany(PREFIX, { status: 'trial', contactEmail: `${label}-${PREFIX}@example.com` });
    await prisma.subscription.update({
      where: { id: company.subscriptionId },
      data: { startedAt: day(datePlusDays(today(), -30)), trialEndsAt: day(datePlusDays(today(), daysLeft)) },
    });
    return company;
  }

  it('geht bei 7 und bei 1 Tag genau einmal hinaus und beim zweiten Lauf nicht noch einmal', async () => {
    const c = await trial('r7', 7);
    const service = new TrialReminderService(prisma, audit, mailer());
    const mine = () => sent.filter((m) => m.email.startsWith('r7-'));

    await service.sendDue();
    await service.sendDue();
    expect(mine()).toHaveLength(1);

    await prisma.subscription.update({ where: { id: c.subscriptionId }, data: { trialEndsAt: day(datePlusDays(today(), 1)) } });
    await service.sendDue();
    await service.sendDue();
    expect(mine()).toHaveLength(2);
  });

  it('zu früh (8 Tage) geht nichts hinaus; eine Verlängerung setzt die Erinnerung zurück', async () => {
    const c = await trial('r8', 8);
    const service = new TrialReminderService(prisma, audit, mailer());
    const mine = () => sent.filter((m) => m.email.startsWith('r8-'));
    await service.sendDue();
    expect(mine()).toHaveLength(0);

    await prisma.subscription.update({ where: { id: c.subscriptionId }, data: { trialEndsAt: day(datePlusDays(today(), 7)) } });
    await service.sendDue();
    expect(mine()).toHaveLength(1);
    // Verlängert und wieder auf 7 Tage vor dem neuen Ende: eine neue Erinnerung.
    await prisma.subscription.update({ where: { id: c.subscriptionId }, data: { trialEndsAt: day(datePlusDays(today(), 6)) } });
    await service.sendDue();
    expect(mine()).toHaveLength(2);
  });

  it('scheitert der Versand, steht die Mail als fehlgeschlagen im Protokoll und der nächste Lauf versucht es erneut', async () => {
    const c = await trial('rfail', 3);
    const failed = await new TrialReminderService(prisma, audit, mailer(true)).sendDue();
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    const row = await prisma.mailDelivery.findFirstOrThrow({ where: { companyId: c.id } });
    expect(row.deliveryStatus).toBe('failed');
    expect(row.dedupeKey).toBeNull();

    await new TrialReminderService(prisma, audit, mailer()).sendDue();
    expect(sent.filter((m) => m.email.startsWith('rfail-'))).toHaveLength(1);
  });
});

describe('Hängende Reservierungen', () => {
  it('gibt eine seit über 30 Minuten wartende Systemmail frei und lässt eine frische stehen', async () => {
    const c = await createCompany(PREFIX, { contactEmail: `haengt-${PREFIX}@example.com` });
    const base = {
      companyId: c.id,
      channel: 'transactional' as const,
      subject: 'Betreff',
      contentSnapshot: 'Text',
      recipientAddress: `haengt-${PREFIX}@example.com`,
      deliveryStatus: 'sending' as const,
    };
    const old = await prisma.mailDelivery.create({
      data: { ...base, dedupeKey: `${PREFIX}-alt`, quotaKeyHash: 'k', lastAttemptAt: new Date(Date.now() - 31 * 60 * 1000) },
    });
    // Alt angelegt, aber frischer Versandbeginn: läuft noch, wird nicht freigegeben.
    const slow = await prisma.mailDelivery.create({
      data: { ...base, dedupeKey: `${PREFIX}-langsam`, createdAt: new Date(Date.now() - 31 * 60 * 1000), lastAttemptAt: new Date() },
    });
    const fresh = await prisma.mailDelivery.create({ data: { ...base, dedupeKey: `${PREFIX}-neu`, lastAttemptAt: new Date() } });

    expect(await new TrialReminderService(prisma, audit, mailer()).releaseHanging()).toBeGreaterThanOrEqual(1);
    expect(await prisma.mailDelivery.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({
      deliveryStatus: 'failed',
      lastErrorClass: 'abgebrochen',
      dedupeKey: null,
      quotaKeyHash: null,
    });
    expect(await prisma.mailDelivery.findUniqueOrThrow({ where: { id: slow.id } })).toMatchObject({ deliveryStatus: 'sending', dedupeKey: `${PREFIX}-langsam` });
    expect(await prisma.mailDelivery.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({
      deliveryStatus: 'sending',
      dedupeKey: `${PREFIX}-neu`,
    });
  });
});

describe('Mail-Protokoll', () => {
  it('filtert nach Status und Organisation, blättert und maskiert Links im Wortlaut', async () => {
    const c = await createCompany(PREFIX, { contactEmail: `log-${PREFIX}@example.com` });
    const base = { companyId: c.id, channel: 'transactional' as const, subject: 'Betreff', contentSnapshot: 'Link https://app.example.com/registration/confirm/geheim123?token=abc und mehr' };
    const a = await prisma.mailDelivery.create({ data: { ...base, recipientAddress: `log-${PREFIX}@example.com`, deliveryStatus: 'sent', sentAt: new Date() } });
    await prisma.mailDelivery.create({ data: { ...base, recipientAddress: `log-${PREFIX}@example.com`, deliveryStatus: 'failed', errorCount: 1 } });
    await prisma.mailDelivery.create({ data: { ...base, recipientAddress: `log-${PREFIX}@example.com`, deliveryStatus: 'queued' } });
    const service = new MailLogService(prisma);

    expect((await service.list({ companyId: c.id })).total).toBe(3);
    expect((await service.list({ companyId: c.id, status: 'sent' })).entries.map((e) => e.status)).toEqual(['sent']);
    expect((await service.list({ companyId: c.id, status: 'pending' })).total).toBe(1);
    expect((await service.list({ companyId: c.id, status: 'failed' })).total).toBe(1);
    const page = await service.list({ companyId: c.id, page: 2, perPage: 2 });
    expect(page.entries).toHaveLength(1);
    expect(page.total).toBe(3);

    const detail = await service.detail(a.id);
    expect(detail.text).not.toContain('geheim123');
    expect(detail.text).not.toContain('token=abc');
    expect(detail.text).toContain('mehr');
    await expect(service.detail('00000000-0000-4000-8000-000000000000')).rejects.toBeInstanceOf(MailNotFoundError);
  });
});
