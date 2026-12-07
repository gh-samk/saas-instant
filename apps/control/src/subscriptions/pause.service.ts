import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma as PrismaRuntime } from '.prisma/control-client';
import type { InvoiceStatus, Prisma, SubscriptionPhase } from '.prisma/control-client';
import { datePlusDays, today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { performStatusChange } from '../companies/status-change';
import { decimalAsCent } from '../invoices/invoice.amount';
import { lockInvoice } from '../invoices/invoice.query';
import { isBusy } from '../instances/instance.rules';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { ProvisionerRegistry } from '../provisioning/provisioner-registry';

/** So viele Tage nach der Fälligkeit pausiert eine unbezahlte Rechnung das Abo der betroffenen App. */
export const PAUSE_AFTER_DAYS = 14;

/**
 * Nur versendete Rechnungen zählen (eine nur festgeschriebene, nie versendete schon nicht) und nur mit mindestens einer
 * erfassten Zahlungserinnerung (Audit `invoice.payment_reminder`): erst gemahnt, dann pausiert.
 */
const OPEN_STATES: InvoiceStatus[] = ['sent', 'partially_paid'];

const PAUSE_MESSAGE = 'Pausiert: eine Rechnung ist seit mehr als 14 Tagen überfällig. Nach der Zahlung startet die Instanz wieder.';

/** Ein fälliger Wechsel zwischen `paying` und `paused`. */
export interface PauseChange {
  companyId: string;
  subscriptionId: string;
  name: string;
  fromStatus: SubscriptionPhase;
  afterStatus: SubscriptionPhase;
  reason: string;
  /** Beim Pausieren: der Vermerk „vom Zeitplan", der das automatische Aufheben erlaubt. */
  extraData?: { pausedAutomatically: true };
  /** Beim Pausieren: prüft unter Rechnungssperre erneut, dass die Rechnung noch überfällig ist (Wettlauf mit einer Zahlung). */
  guard?: (tx: Prisma.TransactionClient) => Promise<boolean>;
}

interface Actor {
  userId: string | null;
  name: string;
}

/**
 * Phase `paused`: Eine Rechnung, die seit `PAUSE_AFTER_DAYS` Tagen überfällig ist, pausiert das zahlende Abo jeder App,
 * die auf ihr steht (Posten mit `appId`). Die Instanz wird gestoppt, die Daten bleiben. Ist nichts mehr überfällig
 * (Zahlung vermerkt), geht das Abo wieder auf `paying` und die Instanz startet. Pausieren und Aufheben geschehen nur
 * automatisch; von Hand ist aus der Pause nur `ended` oder `exempt` möglich (`pausedAutomatically` ist damit immer true
 * und bleibt als Absicherung der automatischen Aufhebung stehen).
 *
 * Der Wechsel hat keine Geldfolge (keine Rechnung, kein Betrag) und ist idempotent (bedingtes Schreiben).
 */
@Injectable()
export class PauseService {
  private readonly logger = new Logger(PauseService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly provisioners: ProvisionerRegistry,
    /** Schickt die Pause-Mitteilung; ohne ihn (Prüfläufe) entfällt sie. */
    @Optional() private readonly mail?: MailService,
  ) {}

  /** Überfällige (Organisation, App)-Paare der Rechnungen mit der Nummer der ersten Rechnung. */
  private async overdue(companyId?: string, db: Prisma.TransactionClient | PrismaService = this.prisma): Promise<Map<string, string>> {
    const limit = toDate(datePlusDays(today(), -PAUSE_AFTER_DAYS));
    const rows = await db.invoice.findMany({
      where: {
        ...(companyId !== undefined ? { companyId } : {}),
        dueDate: { lte: limit },
        status: { in: OPEN_STATES },
        // Eine Stornorechnung ist nie überfällig.
        cancelledInvoiceId: null,
      },
      orderBy: { dueDate: 'asc' },
      select: {
        id: true,
        companyId: true,
        invoiceNumber: true,
        paidAmount: true,
        lines: { select: { grossAmount: true, appId: true } },
      },
    });
    const reminded = new Set(
      (
        await db.auditLog.findMany({
          where: { action: AUDIT_ACTION.invoicePaymentReminder, objectId: { in: rows.map((row) => row.id) } },
          select: { objectId: true },
        })
      ).map((entry) => entry.objectId),
    );
    const pairs = new Map<string, string>();
    for (const row of rows) {
      if (!reminded.has(row.id)) continue;
      const gross = row.lines.reduce((sum, line) => sum + (decimalAsCent(line.grossAmount) ?? 0), 0);
      if (gross <= 0 || gross - (decimalAsCent(row.paidAmount) ?? 0) <= 0) continue;
      for (const appId of new Set(row.lines.map((line) => line.appId))) {
        if (appId === null) continue;
        const key = `${row.companyId}:${appId}`;
        if (!pairs.has(key)) pairs.set(key, row.invoiceNumber ?? '');
      }
    }
    return pairs;
  }

  /**
   * Im Schreibvorgang des Pausierens: sperrt die offenen, überfälligen Rechnungen der Organisation (eine gleichzeitige
   * Zahlung wartet dann, bis der Wechsel fertig ist, und hebt ihn danach auf) und prüft erneut, ob das Paar noch überfällig ist.
   */
  private async stillOverdue(tx: Prisma.TransactionClient, companyId: string, appId: string): Promise<boolean> {
    const limit = toDate(datePlusDays(today(), -PAUSE_AFTER_DAYS));
    const open = await tx.invoice.findMany({
      where: { companyId, dueDate: { lte: limit }, status: { in: OPEN_STATES }, cancelledInvoiceId: null },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    for (const { id } of open) await lockInvoice(tx, id);
    return (await this.overdue(companyId, tx)).has(`${companyId}:${appId}`);
  }

  /** Alle fälligen Wechsel (`paying` → `paused` und `paused` → `paying`), auf eine Organisation begrenzbar. */
  async changes(companyId?: string): Promise<PauseChange[]> {
    const overdue = await this.overdue(companyId);
    const scope = companyId !== undefined ? { companyId } : {};
    const [paying, paused] = await Promise.all([
      overdue.size === 0
        ? Promise.resolve([])
        : this.prisma.subscription.findMany({
            where: {
              ...scope,
              phase: 'paying',
              OR: [...overdue.keys()].map((key) => {
                const [company, app] = key.split(':') as [string, string];
                return { companyId: company, appId: app };
              }),
            },
            select: { id: true, companyId: true, appId: true, company: { select: { name: true } } },
          }),
      this.prisma.subscription.findMany({
        where: { ...scope, phase: 'paused', pausedAutomatically: true },
        select: { id: true, companyId: true, appId: true, company: { select: { name: true } } },
      }),
    ]);
    return [
      ...paying.map((row) => ({
        companyId: row.companyId,
        subscriptionId: row.id,
        name: row.company.name,
        fromStatus: 'paying' as const,
        afterStatus: 'paused' as const,
        reason: `Rechnung ${overdue.get(`${row.companyId}:${row.appId}`)} seit ${PAUSE_AFTER_DAYS} Tagen überfällig`,
        extraData: { pausedAutomatically: true as const },
        guard: (tx: Prisma.TransactionClient) => this.stillOverdue(tx, row.companyId, row.appId),
      })),
      ...paused
        .filter((row) => !overdue.has(`${row.companyId}:${row.appId}`))
        .map((row) => ({
          companyId: row.companyId,
          subscriptionId: row.id,
          name: row.company.name,
          fromStatus: 'paused' as const,
          afterStatus: 'paying' as const,
          reason: 'keine Rechnung mehr überfällig',
        })),
    ];
  }

  /**
   * Nach einer vermerkten Zahlung: hebt die Pause der Organisation auf, wo nichts mehr überfällig ist, und startet die
   * Instanz. Wirft nie — die Zahlung ist gespeichert; was hier misslingt, holt der nächtliche Zeitplan nach.
   */
  async resumeAfterPayment(companyId: string, actor: Actor, source?: InquirySource): Promise<void> {
    try {
      const resumes = (await this.changes(companyId)).filter((change) => change.afterStatus === 'paying');
      for (const change of resumes) {
        await performStatusChange(this.prisma, this.audit, {
          companyId,
          subscriptionId: change.subscriptionId,
          fromStatus: change.fromStatus,
          afterStatus: change.afterStatus,
          action: AUDIT_ACTION.companyStatusAutomatic,
          trigger: 'payment',
          actor: actor.name,
          userId: actor.userId,
          introduction: 'Status automatisch gewechselt',
          reason: 'Rechnung bezahlt',
          source,
        });
        await this.syncInstance(change.subscriptionId, actor);
      }
    } catch (exception) {
      this.logger.error(
        `Pause der Organisation ${companyId} nach der Zahlung nicht aufgehoben: ` +
          `${exception instanceof Error ? exception.message : String(exception)}. Der Zeitplan versucht es nachts erneut.`,
      );
    }
  }

  /**
   * Teilt der Organisation mit, dass die App pausiert wurde (Daten bleiben, nach der Zahlung läuft sie wieder), mit
   * Produkt- und Absendernamen der App. Einmal je Pause: `MailDelivery.dedupeKey` (Abo, Tag des Wechsels). Wirft nie —
   * eine nicht zugestellte Mitteilung ändert nichts an der Pause; sie steht dann als fehlgeschlagen im Mail-Protokoll.
   */
  async notifyPaused(subscriptionId: string): Promise<void> {
    if (this.mail === undefined) return;
    try {
      const row = await this.prisma.subscription.findUnique({
        where: { id: subscriptionId },
        select: { phase: true, companyId: true, appId: true, lastPhaseChangeAt: true, app: { select: { slug: true } }, company: { select: { name: true, contactEmail: true } } },
      });
      const email = (row?.company.contactEmail ?? '').trim();
      if (row === null || row.phase !== 'paused' || email === '') return;
      const content = await this.mail.pausedContent(row.company.name, row.app.slug);
      let reservation: { id: string };
      try {
        reservation = await this.prisma.mailDelivery.create({
          data: {
            companyId: row.companyId,
            appId: row.appId,
            recipientAddress: email,
            channel: 'transactional',
            subject: content.subject,
            contentSnapshot: content.text,
            deliveryStatus: 'sending',
            lastAttemptAt: new Date(),
            dedupeKey: `paused-notice:${subscriptionId}:${row.lastPhaseChangeAt?.toISOString().slice(0, 10) ?? ''}`,
          },
          select: { id: true },
        });
      } catch (exception) {
        if (exception instanceof PrismaRuntime.PrismaClientKnownRequestError && exception.code === 'P2002') return;
        throw exception;
      }
      try {
        await this.mail.sendPausedNotice(email, content, row.app.slug);
      } catch (exception) {
        await this.prisma.mailDelivery.update({
          where: { id: reservation.id },
          data: { deliveryStatus: 'failed', errorCount: 1, lastAttemptAt: new Date(), dedupeKey: null },
        });
        throw exception;
      }
      await this.prisma.mailDelivery.update({
        where: { id: reservation.id },
        data: { deliveryStatus: 'sent', sentAt: new Date(), lastAttemptAt: new Date() },
      });
    } catch (exception) {
      this.logger.error(`Pause-Mitteilung zu Abo ${subscriptionId} ging nicht hinaus: ${exception instanceof Error ? exception.message : String(exception)}`);
    }
  }

  /**
   * Bringt die Instanz eines Abos zur Phase: `paused` stoppt eine laufende Instanz, jede laufende Phase startet eine
   * pausierte wieder (`ended` nicht: dort bleibt sie gestoppt bis zur Archivierung). Auch für die Pause von Hand.
   * Wirft nie; ein Fehlschlag steht im Audit-Log und wird nachts wiederholt (`syncAll`).
   */
  async syncInstance(subscriptionId: string, actor: Actor): Promise<void> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: {
        phase: true,
        instance: { select: { id: true, subdomain: true, status: true, provider: true, providerRef: true, updateState: true, updateStartedAt: true, adoptingSince: true } },
      },
    });
    const instance = subscription?.instance;
    if (!subscription || !instance) return;
    const pausing = subscription.phase === 'paused' && instance.status === 'active';
    const resuming = subscription.phase !== 'paused' && subscription.phase !== 'ended' && instance.status === 'paused';
    if (!pausing && !resuming) return;
    // Stoppen mitten in einem Update oder einer Übernahme würde unterlaufen; der nächtliche Abgleich holt es nach.
    if (pausing && isBusy(instance)) return;

    try {
      if (instance.providerRef === null) throw new Error('Beim Anbieter ist keine Anwendung hinterlegt.');
      const provisioner = this.provisioners.get(instance.provider);
      if (pausing) await provisioner.stop(instance.providerRef);
      else await provisioner.start(instance.providerRef);
      const { count } = await this.prisma.instance.updateMany({
        where: { id: instance.id, status: instance.status },
        data: pausing ? { status: 'paused', message: PAUSE_MESSAGE } : { status: 'active', message: null },
      });
      if (count === 0) return;
      await this.audit.log({
        userId: actor.userId,
        actor: actor.name,
        action: pausing ? AUDIT_ACTION.instancePaused : AUDIT_ACTION.instanceResumed,
        objectType: 'Instance',
        objectId: instance.id,
        beforeValue: { status: instance.status },
        afterValue: { status: pausing ? 'paused' : 'active', subdomain: instance.subdomain },
      });
      // Wurde das Abo inzwischen wieder aufgehoben (Zahlung zwischen Stoppen und Schreiben), startet die Instanz sofort.
      if (pausing) {
        const now = await this.prisma.subscription.findUnique({ where: { id: subscriptionId }, select: { phase: true } });
        if (now !== null && now.phase !== 'paused' && now.phase !== 'ended') await this.syncInstance(subscriptionId, actor);
      }
    } catch (exception) {
      const reason = exception instanceof Error ? exception.message : String(exception);
      this.logger.error(`${pausing ? 'Pausieren' : 'Wiederaufnahme'} von ${instance.subdomain} fehlgeschlagen: ${reason}`);
      await this.audit
        .log({
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.instancePauseFailed,
          objectType: 'Instance',
          objectId: instance.id,
          afterValue: { subdomain: instance.subdomain, wanted: pausing ? 'paused' : 'active', reason: reason.slice(0, 300) },
        })
        .catch(() => undefined);
    }
  }

  /** Gleicht alle Instanzen mit der Phase ihres Abos ab (nachts; holt Fehlschläge nach). Gibt die Zahl der Versuche zurück. */
  async syncAll(actor: Actor): Promise<number> {
    const rows = await this.prisma.subscription.findMany({
      where: {
        OR: [
          { phase: 'paused', instance: { is: { status: 'active' } } },
          { phase: { notIn: ['paused', 'ended'] }, instance: { is: { status: 'paused' } } },
        ],
      },
      select: { id: true },
    });
    for (const row of rows) await this.syncInstance(row.id, actor);
    return rows.length;
  }
}
