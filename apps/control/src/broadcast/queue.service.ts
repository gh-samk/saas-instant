import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { today } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { dayReadable } from '../common/calendar';
import { MailAppUnknownError, MailSendError, MailService } from '../mail/mail.service';
import type { ErrorClass } from '../mail/mail.service';
import { writeSystemNote } from '../notes/system-note';
import { PrismaService } from '../prisma/prisma.service';
import { VaultService } from '../vault/vault.service';
import { NOTICE_KEY_PREFIX, NoticeService } from './notice.service';

/** Wie oft eine einzelne Mail höchstens versucht wird. */
export const MAX_ATTEMPTS = 3;

/** Empfängerabsagen werden nicht wiederholt. */
const WITHOUT_RETRY: readonly ErrorClass[] = ['empfaenger_abgewiesen'];

export interface SendRunResult {
  considered: number;
  sent: number;
  retry: number;
  failed: number;
  /** Empfänger, die vor dem Versand aus dem Kreis gefallen sind: nicht verschickt, protokolliert. */
  skipped: number;
  /** Zeilen, die aus einem abgebrochenen Lauf hängengeblieben waren. */
  cleanedUp: number;
}

/**
 * Die Warteschlange der Mitteilungen: jede Mail einzeln, mit Abstand, mit Wiederholung bei Fehlern.
 *
 * Eingestellt wird in `NoticeService.enqueue` (eine Zeile in `MailDelivery` je Organisation, Status `queued`), versendet
 * hier. Der Abstand zwischen zwei Mails schont die Zustellbarkeit der Domäne, an der auch die Rechnungen hängen. Der
 * Stand jeder Mail steht im Mail-Protokoll.
 */
@Injectable()
export class QueueService {
  private readonly logger = new Logger(QueueService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly notices: NoticeService,
    /** Ohne entsperrten Tresor sind Adressen und Texte der Mails nicht lesbar: dann versendet der Lauf nichts. */
    @Optional() private readonly vault?: VaultService,
  ) {}

  private locked(): boolean {
    return this.vault !== undefined && !this.vault.isReady();
  }

  /** Der Versandlauf, jede Minute. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'mitteilungen-versand' })
  async minutelyRun(): Promise<void> {
    if (this.config.get<string>('CONTROL_BROADCAST_ENABLED', 'ja') === 'nein') return;
    if (this.running || this.locked()) return;
    this.running = true;
    try {
      await this.executeSendRun();
    } catch (exception) {
      this.logger.error(`Versandlauf abgebrochen: ${exception instanceof Error ? exception.message : String(exception)}`);
    } finally {
      this.running = false;
    }
  }

  /** Arbeitet die fälligen Zeilen ab. Öffentlich, damit sich der Lauf prüfen und von Hand nachholen lässt. */
  async executeSendRun(
    atMost = Number(this.config.get<string>('CONTROL_BROADCAST_PER_RUN', '20')),
    intervalMs = Number(this.config.get<string>('CONTROL_BROADCAST_INTERVAL_MS', '5000')),
  ): Promise<SendRunResult> {
    if (this.locked()) return { considered: 0, sent: 0, retry: 0, failed: 0, skipped: 0, cleanedUp: 0 };
    const cleanedUp = await this.releasePending();
    const due = await this.prisma.mailDelivery.findMany({
      where: {
        deliveryStatus: 'queued',
        dedupeKey: { startsWith: NOTICE_KEY_PREFIX },
        OR: [{ nextAttemptFrom: null }, { nextAttemptFrom: { lte: new Date() } }],
      },
      orderBy: { createdAt: 'asc' },
      take: Math.max(1, atMost),
      select: { id: true },
    });
    const result: SendRunResult = { considered: due.length, sent: 0, retry: 0, failed: 0, skipped: 0, cleanedUp };
    for (const [index, row] of due.entries()) {
      // Abstand ZWISCHEN den Mails, nicht davor: die erste soll nicht unnötig warten.
      if (index > 0 && intervalMs > 0) await new Promise((done) => setTimeout(done, intervalMs));
      const outcome = await this.sendOne(row.id);
      if (outcome !== 'nothing') result[outcome] += 1;
    }
    return result;
  }

  /** Verschickt genau eine Zeile. Wer sie zuerst auf `sending` setzt, versendet; ein zweiter Lauf findet nichts mehr. */
  async sendOne(deliveryId: string): Promise<'sent' | 'retry' | 'failed' | 'skipped' | 'nothing'> {
    const claimed = await this.prisma.mailDelivery.updateMany({
      where: { id: deliveryId, deliveryStatus: 'queued', dedupeKey: { startsWith: NOTICE_KEY_PREFIX } },
      data: { deliveryStatus: 'sending', lastAttemptAt: new Date() },
    });
    if (claimed.count !== 1) return 'nothing';

    let row;
    let stillThere: boolean;
    try {
      row = await this.prisma.mailDelivery.findUniqueOrThrow({
        where: { id: deliveryId },
        select: { companyId: true, appId: true, recipientAddress: true, subject: true, contentSnapshot: true, errorCount: true },
      });
      // Unmittelbar vor dem Versand: gehört er noch dazu? Zwischen Einstellen und Versand können Stunden liegen.
      stillThere = row.companyId !== null && row.appId !== null && (await this.notices.stillRecipient(row.companyId, row.appId, row.recipientAddress));
    } catch (exception) {
      // Das Lesen scheiterte (z. B. der Tresor wurde währenddessen gesperrt): nichts ging hinaus, die Zeile wartet wieder.
      await this.prisma.mailDelivery.updateMany({ where: { id: deliveryId, deliveryStatus: 'sending' }, data: { deliveryStatus: 'queued' } });
      this.logger.warn(`Mitteilung ${deliveryId} nicht lesbar, bleibt in der Warteschlange: ${exception instanceof Error ? exception.message : String(exception)}`);
      return 'nothing';
    }
    if (!stillThere) {
      await this.prisma.$transaction(async (tx) => {
        await tx.mailDelivery.update({ where: { id: deliveryId }, data: { deliveryStatus: 'rejected', lastErrorClass: 'abgebrochen', nextAttemptFrom: null } });
        await this.audit.log(
          { userId: null, actor: 'versandlauf', action: AUDIT_ACTION.broadcastSkipped, objectType: 'MailDelivery', objectId: deliveryId, afterValue: { reason: 'recipient_dropped' }, ip: null, userAgent: null },
          tx,
        );
      });
      return 'skipped';
    }
    try {
      const app = row.appId === null ? null : await this.prisma.app.findUnique({ where: { id: row.appId }, select: { slug: true } });
      // Ohne bekannte App geht nichts hinaus (kein Rückfall auf eine andere Marke): `sendAppNotice` wirft dann.
      await this.mail.sendAppNotice(row.recipientAddress, row.subject, row.contentSnapshot, app?.slug ?? '');
    } catch (exception) {
      return this.recordFailure(deliveryId, row.errorCount, exception);
    }

    const day = today();
    await this.prisma.$transaction(async (tx) => {
      await tx.mailDelivery.update({
        where: { id: deliveryId },
        data: { deliveryStatus: 'sent', sentAt: new Date(), lastErrorClass: null, nextAttemptFrom: null },
      });
      // Jede versendete Mitteilung steht im Verlauf der Organisation.
      if (row.companyId !== null) {
        await writeSystemNote(tx, row.companyId, `Mitteilung versendet: „${row.subject}", ${dayReadable(day)}`, day);
      }
      await this.audit.log(
        {
          userId: null,
          actor: 'versandlauf',
          action: AUDIT_ACTION.broadcastSent,
          objectType: 'MailDelivery',
          objectId: deliveryId,
          afterValue: { attempt: row.errorCount + 1 },
          ip: null,
          userAgent: null,
        },
        tx,
      );
    });
    return 'sent';
  }

  private async recordFailure(deliveryId: string, errorCount: number, exception: unknown): Promise<'retry' | 'failed'> {
    const errorClass: ErrorClass = exception instanceof MailSendError ? exception.errorClass : 'unknown';
    const attempts = errorCount + 1;
    // Eine unbekannte App wird nicht besser, wenn man es noch einmal versucht.
    const retry = !WITHOUT_RETRY.includes(errorClass) && !(exception instanceof MailAppUnknownError) && attempts < MAX_ATTEMPTS;
    await this.prisma.$transaction(async (tx) => {
      await tx.mailDelivery.update({
        where: { id: deliveryId },
        data: {
          deliveryStatus: retry ? 'queued' : 'failed',
          errorCount: attempts,
          lastErrorClass: errorClass,
          nextAttemptFrom: retry ? this.nextAttempt(attempts) : null,
        },
      });
      await this.audit.log(
        {
          userId: null,
          actor: 'versandlauf',
          action: AUDIT_ACTION.broadcastSendError,
          objectType: 'MailDelivery',
          objectId: deliveryId,
          afterValue: { errorClass, attempt: attempts, retry },
          ip: null,
          userAgent: null,
        },
        tx,
      );
    });
    return retry ? 'retry' : 'failed';
  }

  /**
   * Gibt Zeilen frei, die seit über 30 Minuten auf `sending` stehen (der Prozess endete mitten im Versand). Sie werden
   * NICHT neu eingestellt: ob die Mail hinausging, ist nicht feststellbar, ein zweiter Versuch könnte sie doppelt senden.
   */
  private async releasePending(): Promise<number> {
    const { count } = await this.prisma.mailDelivery.updateMany({
      where: {
        deliveryStatus: 'sending',
        dedupeKey: { startsWith: NOTICE_KEY_PREFIX },
        lastAttemptAt: { lt: new Date(Date.now() - 30 * 60 * 1000) },
      },
      data: { deliveryStatus: 'failed', lastErrorClass: 'abgebrochen' },
    });
    if (count > 0) {
      this.logger.warn(`${count} Mitteilungen hingen im Versand und wurden als abgebrochen vermerkt; ob sie hinausgingen, ist nicht feststellbar.`);
    }
    return count;
  }

  private nextAttempt(attempt: number): Date {
    const minutes = Number(this.config.get<string>('CONTROL_BROADCAST_RETRY_MINUTES', '15'));
    return new Date(Date.now() + minutes * attempt * 60 * 1000);
  }
}
