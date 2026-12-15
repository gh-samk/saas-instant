import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '.prisma/control-client';
import { datePlusDays, dateStringFromDate, today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { dayReadable } from '../common/calendar';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';

/** So viele Tage vor dem Ende der Testphase geht eine Erinnerung hinaus (je Abo und Enddatum genau eine je Frist). */
export const REMINDER_DAYS = [7, 1] as const;

export interface ReminderResult {
  sent: number;
  /** Schon verschickt, keine Adresse oder die Testphase ist zu kurz für diese Frist. */
  skipped: number;
  failed: number;
}

/**
 * Erinnerungen vor dem Ende der Testphase (7 und 1 Tag vorher), je App mit deren Produkt- und Absendernamen.
 *
 * IDEMPOTENT ÜBER `MailDelivery.dedupeKey` (Abo, Enddatum, Frist): Die Zeile entsteht VOR dem Versand, die
 * Unique-Bedingung der Datenbank lässt auch zwei gleichzeitige Läufe nur eine Mail auslösen. Ein Fehlschlag gibt den
 * Schlüssel frei (die Zeile bleibt als „fehlgeschlagen" im Mail-Protokoll), der nächste Lauf versucht es erneut. Weil
 * das Enddatum im Schlüssel steht, setzt eine Verlängerung der Testphase die Erinnerungen von selbst zurück.
 */
@Injectable()
export class TrialReminderService {
  private readonly logger = new Logger(TrialReminderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  /**
   * Gibt hängengebliebene Reservierungen frei: Systemmails (Erinnerungen, Anfrage-Bestätigungen), die seit über 30
   * Minuten seit Versandbeginn (`lastAttemptAt`) auf `sending` stehen, weil der Prozess mitten im Versand endete. Sie werden als „abgebrochen" vermerkt und
   * geben Schlüssel und Kontingent frei; ob die Mail hinausging, ist nicht feststellbar, ein zweiter Versuch kann sie
   * doppelt senden. Mitteilungen haben ihre eigene Freigabe (`QueueService`).
   */
  async releaseHanging(): Promise<number> {
    const { count } = await this.prisma.mailDelivery.updateMany({
      where: { channel: 'transactional', deliveryStatus: 'sending', lastAttemptAt: { lt: new Date(Date.now() - 30 * 60 * 1000) } },
      data: { deliveryStatus: 'failed', lastErrorClass: 'abgebrochen', dedupeKey: null, quotaKeyHash: null, quotaDomainHash: null },
    });
    if (count > 0) this.logger.warn(`${count} Systemmails hingen im Versand und wurden als abgebrochen vermerkt.`);
    return count;
  }

  async sendDue(): Promise<ReminderResult> {
    await this.releaseHanging();
    const day = today();
    const result: ReminderResult = { sent: 0, skipped: 0, failed: 0 };
    const rows = await this.prisma.subscription.findMany({
      where: {
        phase: 'trial',
        trialEndsAt: { gt: toDate(day), lte: toDate(datePlusDays(day, REMINDER_DAYS[0])) },
      },
      select: {
        id: true,
        startedAt: true,
        trialEndsAt: true,
        appId: true,
        app: { select: { slug: true } },
        companyId: true,
        company: { select: { name: true, contactEmail: true } },
      },
    });
    for (const row of rows) {
      try {
        const outcome = await this.remind(row, day);
        result[outcome] += 1;
      } catch (exception) {
        result.failed += 1;
        this.logger.error(
          `Erinnerung für Abo ${row.id} fehlgeschlagen: ${exception instanceof Error ? exception.message : String(exception)}`,
        );
      }
    }
    if (rows.length > 0) {
      this.logger.log(`Erinnerungen ${day}: ${result.sent} verschickt, ${result.skipped} übersprungen, ${result.failed} fehlgeschlagen.`);
    }
    return result;
  }

  private async remind(
    row: {
      id: string;
      startedAt: Date | null;
      trialEndsAt: Date | null;
      appId: string;
      app: { slug: string };
      companyId: string;
      company: { name: string; contactEmail: string | null };
    },
    day: string,
  ): Promise<keyof ReminderResult> {
    const email = (row.company.contactEmail ?? '').trim();
    if (email === '' || row.trialEndsAt === null) return 'skipped';
    const end = dateStringFromDate(row.trialEndsAt);
    const daysLeft = Math.round((toDate(end).getTime() - toDate(day).getTime()) / 86_400_000);
    // Die engste erreichte Frist: wer erst nach der 7-Tage-Marke ins Fenster kommt, bekommt nur die nächste.
    const threshold = daysLeft <= REMINDER_DAYS[1] ? REMINDER_DAYS[1] : REMINDER_DAYS[0];
    // Eine Testphase, die höchstens so lang ist wie die Frist, braucht keine Erinnerung „in 7 Tagen" am Starttag.
    if (row.startedAt !== null && threshold === REMINDER_DAYS[0]) {
      const length = Math.round((row.trialEndsAt.getTime() - row.startedAt.getTime()) / 86_400_000);
      if (length <= REMINDER_DAYS[0]) return 'skipped';
    }

    const content = await this.mail.trialReminderContent(row.company.name, dayReadable(end), daysLeft, row.app.slug);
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
          // Versandbeginn: danach erkennt `releaseHanging`, ob der Versand hängt oder nur langsam ist.
          lastAttemptAt: new Date(),
          dedupeKey: `trial-reminder:${row.id}:${end}:${threshold}`,
        },
        select: { id: true },
      });
    } catch (exception) {
      if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2002') return 'skipped';
      throw exception;
    }

    try {
      await this.mail.sendTrialReminder(email, content, row.app.slug);
    } catch (exception) {
      await this.prisma.mailDelivery.update({
        where: { id: reservation.id },
        data: { deliveryStatus: 'failed', errorCount: 1, lastAttemptAt: new Date(), dedupeKey: null },
      });
      this.logger.error(
        `Erinnerung (${threshold} Tag(e) vor Ende) für Abo ${row.id} ging nicht hinaus: ` +
          `${exception instanceof Error ? exception.message : String(exception)}`,
      );
      return 'failed';
    }
    await this.prisma.mailDelivery.update({
      where: { id: reservation.id },
      data: { deliveryStatus: 'sent', sentAt: new Date(), lastAttemptAt: new Date() },
    });
    await this.audit.log({
      userId: null,
      actor: 'schedule',
      action: AUDIT_ACTION.trialReminderSent,
      objectType: 'Subscription',
      objectId: row.id,
      afterValue: { daysBefore: threshold, trialEndsAt: end },
    });
    return 'sent';
  }
}
