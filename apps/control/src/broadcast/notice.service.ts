import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { SubscriptionPhase } from '.prisma/control-client';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import type { FramedMail } from '../mail/layout';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { SUBSCRIPTION_PHASES } from '../subscriptions/subscription.status';
import { NoRecipientError } from './broadcast.errors';

/** Wer handelt — aus der Sitzung. */
export interface Actor {
  userId: string | null;
  name: string;
}

/**
 * Laufende und pausierte Abos: wer die App nutzt (oder nur wegen einer offenen Rechnung gerade nicht). Ausgenommen sind
 * Anfrage und Demo (noch keine Nutzung) und beendete Abos.
 */
const NOT_RUNNING: readonly SubscriptionPhase[] = ['inquiry', 'demo', 'ended'];
const RUNNING_PHASES = SUBSCRIPTION_PHASES.filter((phase) => !NOT_RUNNING.includes(phase));

/** Beginn des `dedupeKey` der Mitteilungszeilen in `MailDelivery`; die Warteschlange erkennt daran ihre Zeilen. */
export const NOTICE_KEY_PREFIX = 'notice:';

export interface NoticeRecipient {
  companyId: string;
  companyName: string;
  email: string;
}

export interface NoticePreview {
  count: number;
  subject: string;
  /** Der Wortlaut samt Fußtext, genau wie er hinausgeht. */
  text: string;
  /** Die Mitteilung im Design der App. */
  html: string;
}

/**
 * Mitteilungen je App: eine Servicemitteilung der Betreiberin an die Organisationen, die eine App nutzen.
 *
 * Empfänger sind die Kontaktadressen der Organisationen mit laufendem oder pausiertem Abo der gewählten App. Eine
 * Kontaktadresse (`Company.contactEmail`) ist immer die bestätigte: eine neue gilt erst nach dem Klick der neuen
 * Adresse (`EmailConfirmation`). Ausgeschlossen sind außerdem Abos, deren Registrierung noch auf die Bestätigung wartet.
 * Der Versand geht über den Postausgang der Verwaltung im Design der App (`MailService.sendAppNotice`), ohne Abmeldelink.
 */
@Injectable()
export class NoticeService {
  private readonly logger = new Logger(NoticeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  /** Die Empfänger einer App. Eine Organisation hat höchstens ein Abo je App, eine Adresse gehört höchstens einer Organisation. */
  async recipients(appSlug: string): Promise<NoticeRecipient[]> {
    const rows = await this.prisma.subscription.findMany({
      where: {
        app: { slug: appSlug },
        phase: { in: [...RUNNING_PHASES] },
        // Registrierung über den öffentlichen Weg, deren Adresse noch nicht bestätigt ist.
        NOT: { registrationKind: { not: null }, confirmedAt: null },
      },
      select: { companyId: true, company: { select: { name: true, contactEmail: true } } },
      orderBy: { createdAt: 'asc' },
    });
    // `contactEmail` ist verschlüsselt und nicht abfragbar: leere Adressen werden hier aussortiert.
    return rows
      .map((row) => ({ companyId: row.companyId, companyName: row.company.name, email: (row.company.contactEmail ?? '').trim() }))
      .filter((row) => row.email !== '');
  }

  /**
   * Gehört die Adresse unmittelbar vor dem Versand noch dazu? Dieselben Regeln wie `recipients`, für eine Organisation
   * und eine App: laufende oder pausierte Phase, keine unbestätigte Registrierung, und die Kontaktadresse ist noch die,
   * an die eingestellt wurde (eine inzwischen geänderte Adresse ist nicht bestätigt).
   */
  async stillRecipient(companyId: string, appId: string, address: string): Promise<boolean> {
    const row = await this.prisma.subscription.findFirst({
      where: { companyId, appId, phase: { in: [...RUNNING_PHASES] }, NOT: { registrationKind: { not: null }, confirmedAt: null } },
      select: { company: { select: { contactEmail: true } } },
    });
    return row !== null && (row.company.contactEmail ?? '').trim().toLowerCase() === address.trim().toLowerCase();
  }

  /** Empfängerzahl und Aussehen vor dem Senden. Verschickt nichts. */
  async preview(appSlug: string, subject: string, text: string): Promise<NoticePreview> {
    await this.requireApp(appSlug);
    const full = this.mail.noticeText(text, appSlug);
    const framed: FramedMail = this.mail.noticePreview(subject, full, appSlug);
    return { count: (await this.recipients(appSlug)).length, subject, text: full, html: framed.html };
  }

  /**
   * Stellt die Mitteilung für alle Empfänger in die Warteschlange (`QueueService` verschickt sie einzeln mit Abstand).
   * Alles oder nichts: ohne Empfänger wird nichts eingestellt. Die Zeile je Organisation trägt den Wortlaut als Nachweis;
   * der Schlüssel `notice:<Lauf>:<Organisation>` verhindert doppelte Zeilen je Lauf.
   */
  async enqueue(
    appSlug: string,
    subject: string,
    text: string,
    actor: Actor,
    source: InquirySource,
    requestKey: string = randomUUID(),
  ): Promise<{ enqueued: number; alreadyEnqueued: boolean }> {
    const app = await this.requireApp(appSlug);
    const run = requestKey;
    // Wiederholung mit demselben Schlüssel (Doppelklick, erneuter Versuch nach Zeitüberschreitung): nichts mehr einstellen.
    const existing = await this.prisma.mailDelivery.count({ where: { dedupeKey: { startsWith: `${NOTICE_KEY_PREFIX}${run}:` } } });
    if (existing > 0) return { enqueued: existing, alreadyEnqueued: true };
    const full = this.mail.noticeText(text, appSlug);
    const recipients = await this.recipients(appSlug);
    if (recipients.length === 0) throw new NoRecipientError();

    let created = 0;
    await this.prisma.$transaction(async (tx) => {
      // `skipDuplicates`: zwei gleichzeitige Aufrufe mit demselben Schlüssel stellen jede Organisation nur einmal ein.
      ({ count: created } = await tx.mailDelivery.createMany({
        skipDuplicates: true,
        data: recipients.map((recipient) => ({
          companyId: recipient.companyId,
          appId: app.id,
          recipientAddress: recipient.email,
          channel: 'transactional' as const,
          subject,
          contentSnapshot: full,
          deliveryStatus: 'queued' as const,
          dedupeKey: `${NOTICE_KEY_PREFIX}${run}:${recipient.companyId}`,
        })),
      }));
      if (created === 0) return;
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.broadcastEnqueued,
          objectType: 'App',
          objectId: app.id,
          afterValue: { app: appSlug, recipients: created, subject },
          ...source,
        },
        tx,
      );
    });
    this.logger.log(`Mitteilung „${subject}" (${appSlug}) für ${created} Organisationen eingestellt.`);
    return { enqueued: created === 0 ? recipients.length : created, alreadyEnqueued: created === 0 };
  }

  private async requireApp(appSlug: string): Promise<{ id: string }> {
    const app = await this.prisma.app.findFirst({ where: { slug: appSlug, active: true }, select: { id: true } });
    if (app === null) throw new AppNotFoundError(appSlug);
    return app;
  }
}
