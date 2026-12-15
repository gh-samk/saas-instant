import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '.prisma/control-client';
import type { InquiryKind, SubscriptionPhase } from '.prisma/control-client';
import { datePlusDays, dateStringFromDate, today, toDate } from '@saas-instant/shared';
import { AppsService } from '../apps/apps.service';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { CompanyNotFoundError, StatusUnchangedError } from '../companies/company.errors';
import { checkPaymentPairing } from '../companies/company.service';
import { dayReadable } from '../common/calendar';
import { performStatusChange } from '../companies/status-change';
import { hashToken } from '../common/one-time-token';
import { writeSystemNote } from '../notes/system-note';
import { IntakeSendService, type IntakeLinkSend } from '../intake/intake-send.service';
import { PriceTierUnknownError } from '../invoices/invoice.errors';
import { PricingConfigService } from '../invoices/pricing.config';
import { MailService } from '../mail/mail.service';
import { ManifestService } from '../manifest/manifest.service';
import { PrismaService } from '../prisma/prisma.service';
import { PauseService } from './pause.service';
import type {
  SubscriptionAmountDto,
  SubscriptionCreateDto,
  SubscriptionUpdateDto,
  TrialExtensionDto,
} from './dto/subscription.dto';
import { CONFIRM_MAX_PER_DAY, CONFIRM_MIN_GAP_MS, CONFIRM_VALID_DAYS, newConfirmation } from './confirmation';
import {
  AppNotFoundError,
  AwaitingApprovalError,
  ConfirmationNotPossibleError,
  ConfirmationThrottledError,
  DemoDisabledError,
  NotAwaitingApprovalError,
  PriceTierRequiredError,
  SubscriptionAmbiguousError,
  SubscriptionExistsError,
  SubscriptionNotFoundError,
  SubscriptionPhaseNotAllowedError,
  PhaseTransitionInvalidError,
  TrialExtensionNotAllowedError,
} from './subscription.errors';
import { MANUAL_EXITS_FROM_PAUSE } from './subscription.status';
import {
  asSubscription,
  SUBSCRIPTION_INCLUDE,
  withTierLabel,
  withTierLabels,
  type SubscriptionResponse,
} from './subscription.response';

/** So viele Mails „Testphase verlängert" gehen je Abo und 24 Stunden höchstens hinaus. */
export const TRIAL_EXTENDED_MAILS_PER_DAY = 3;

/** Ergebnis der Kundenmail beim Verlängern; die Oberfläche zeigt `notifyReason`, wenn `notified` falsch ist. */
export interface TrialExtensionNotice {
  /** Die Mail ging hinaus (nur `true`, wenn `notifyCustomer` gesetzt war und der Versand gelang). */
  notified: boolean;
  /** `null` ohne Wunsch oder bei Erfolg; sonst `no_address`, `daily_limit`, `already_sent`, `send_failed` oder `not_configured`. */
  notifyReason: 'no_address' | 'daily_limit' | 'already_sent' | 'send_failed' | 'not_configured' | null;
}

/** Wer handelt — aus der Sitzung, nicht aus dem Body. */
interface Actor {
  userId: string | null;
  name: string;
}

/**
 * Abos: Organisation x App. Hier liegen Phase, Preisstufe, Zahlungsrhythmus,
 * Testphase und der abweichende Betrag; die Organisation hat nur noch einen
 * abgeleiteten Status (`derivedStatus`).
 *
 * Phasenwechsel folgen den Regeln des früheren Statuswechsels: jede Phase auf
 * jede andere, bedingtes Schreiben, systemerzeugte Notiz und Audit-Eintrag in
 * einer Transaktion (`performStatusChange`).
 */
@Injectable()
export class SubscriptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly intakeSend: IntakeSendService,
    private readonly apps: AppsService,
    @Optional() private readonly manifest?: ManifestService,
    /** Prüft die Preisstufe gegen die Preisliste der App; ohne ihn entfällt die Prüfung. */
    @Optional() private readonly priceConfig?: PricingConfigService,
    /** Stoppt beziehungsweise startet die Instanz bei einem Wechsel nach/von `paused`; ohne ihn (Prüfläufe) entfällt das. */
    @Optional() private readonly pause?: PauseService,
    /** Schickt die Mitteilung zur verlängerten Testphase; ohne ihn (Prüfläufe) entfällt sie. */
    @Optional() private readonly mail?: MailService,
  ) {}

  private readonly logger = new Logger(SubscriptionService.name);

  async list(companyId: string): Promise<SubscriptionResponse[]> {
    await this.requireCompany(companyId);
    const rows = await this.prisma.subscription.findMany({
      where: { companyId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: SUBSCRIPTION_INCLUDE,
    });
    return (await withTierLabels(this.prisma, rows)).map(asSubscription);
  }

  async create(
    companyId: string,
    dto: SubscriptionCreateDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<SubscriptionResponse> {
    await this.requireCompany(companyId);
    const app = await this.appBySlug(dto.appSlug);
    const phase = dto.phase ?? 'inquiry';
    // Alles Weitere (Testphase, zahlend, befreit, beendet) geht nur über den Phasenwechsel.
    if (phase !== 'inquiry' && phase !== 'demo') throw new SubscriptionPhaseNotAllowedError(phase);
    if (phase === 'demo' && !app.demoEnabled) throw new DemoDisabledError(app.slug);
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const created = await tx.subscription.create({
          data: {
            companyId,
            appId: app.id,
            phase,
          },
          include: SUBSCRIPTION_INCLUDE,
        });
        await this.audit.log(
          {
            userId: actor.userId,
            actor: actor.name,
            action: AUDIT_ACTION.subscriptionCreated,
            objectType: 'Subscription',
            objectId: created.id,
            afterValue: { companyId, app: app.slug, phase },
            ...source,
          },
          tx,
        );
        return created;
      });
      return asSubscription(await withTierLabel(this.prisma, row));
    } catch (exception) {
      if (isUniqueViolation(exception)) throw new SubscriptionExistsError();
      throw exception;
    }
  }

  /**
   * Das Abo, das eine Anfrage meint: mit `appSlug` das dieser App, sonst das
   * EINZIGE Abo der Organisation (UI 2.0: App-Auswahl). Mehrere Abos ohne
   * App-Angabe sind mehrdeutig. Mit `create` legt der Aufruf das Abo bei Bedarf
   * an (Standard-App, wenn die Organisation noch keins hat); ohne `create`
   * liefert er `null`, wenn es keins gibt.
   */
  async resolve(
    companyId: string,
    appSlug: string | undefined,
    create: boolean,
    actor: Actor = { userId: null, name: 'system' },
    source: InquirySource = { ip: null, userAgent: null },
  ): Promise<string | null> {
    await this.requireCompany(companyId);
    const subs = await this.prisma.subscription.findMany({
      where: { companyId, ...(appSlug ? { app: { slug: appSlug } } : {}) },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (subs.length === 1) return subs[0]!.id;
    if (subs.length > 1) throw new SubscriptionAmbiguousError();
    if (!create) {
      if (appSlug) await this.appBySlug(appSlug);
      return null;
    }
    return (await this.create(companyId, { ...(appSlug ? { appSlug } : {}) }, actor, source)).id;
  }

  async update(
    id: string,
    dto: SubscriptionUpdateDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<SubscriptionResponse & { intakeLink: IntakeLinkSend | null }> {
    // Felder und Phasenwechsel in EINER Transaktion.
    const { claimed, current } = await this.prisma.$transaction(async (tx) => {
      // ERST lesen, DANN sperren: Der Wechsel gilt dem Stand, den der Aufrufer gesehen hat. Der
      // bedingte Schreibvorgang des Wechsels trifft nach einem gleichzeitigen anderen Wechsel nichts
      // mehr (`StatusUnchangedError`), statt still einen zweiten, ungewollten Wechsel zu vollziehen.
      const current = await tx.subscription.findUnique({
        where: { id },
        include: { app: true, company: { select: { name: true, contactEmail: true, intakeLinkSentAt: true } } },
      });
      if (!current) throw new SubscriptionNotFoundError();
      // Der Stand der Freigabe wird UNTER der Sperre gelesen: Eine Buchung, die auf Freigabe wartet, entscheiden nur
      // `approve` und `reject` — ein Phasenwechsel von Hand umginge Prüfung, zweiten Faktor und Audit.
      const [locked] = await tx.$queryRaw<{ awaitingApproval: boolean }[]>`SELECT "awaitingApproval" FROM "Subscription" WHERE "id" = ${id} FOR UPDATE`;
      if (locked?.awaitingApproval === true && dto.phase !== undefined && dto.phase !== current.phase) {
        throw new AwaitingApprovalError();
      }
      // Phase, Stufe und Betrag werden UNTER der Sperre neu gelesen: ein gleichzeitiger Aufruf kann sie seit dem ersten
      // Lesen geändert haben. `phase` gilt für alle Prüfungen unten; `current.phase` bleibt der Stand des Aufrufers für den
      // bedingten Schreibvorgang des Wechsels.
      const fresh = await tx.subscription.findUniqueOrThrow({ where: { id }, select: { phase: true, priceTier: true, customAmount: true } });
      const phase = fresh.phase;
      current.priceTier = fresh.priceTier;
      current.customAmount = fresh.customAmount;
      // `paused` setzt und hebt nur die Automatik (Rechnung überfällig / Zahlung vermerkt, `PauseService`). Von Hand geht
      // weder hinein noch heraus, außer in die Endzustände `ended` und `exempt`; sonst ließe sich die Pause ohne Zahlung umgehen.
      if (
        (dto.phase === 'paused' && phase !== 'paused') ||
        (phase === 'paused' && dto.phase !== undefined && dto.phase !== 'paused' && !MANUAL_EXITS_FROM_PAUSE.includes(dto.phase))
      ) {
        throw new PhaseTransitionInvalidError(phase, dto.phase!);
      }

      // Ein NEU gesetzter Schlüssel muss in jeder Phase eine aktive Stufe der eigenen App sein.
      const newTier = (dto.priceTier ?? '').trim();
      if (newTier !== '' && newTier !== current.priceTier && !(await this.tierActive(tx, current.appId, newTier))) {
        throw new PriceTierUnknownError(newTier);
      }
      // In `paying` geht nur mit Preisstufe (aus diesem Aufruf oder schon am Abo) oder abweichendem Betrag. Bestandsschutz:
      // Ein laufendes oder pausiertes zahlendes Abo behält unverändert eine inzwischen archivierte Stufe der eigenen App
      // (Altpreis; die automatische Aufhebung der Pause setzt es ohne Prüfung zurück). Neu zugewiesen, aus
      // trial/inquiry/demo/exempt gewechselt oder durch Entfernen des Betrags (`setAmount`) wird nur mit AKTIVER Stufe.
      // Der Wechsel am Ende der Testphase (Zeitplan) verlangt die Stufe schon selbst.
      if (dto.phase === 'paying' && phase !== 'paying') {
        await this.requireEffectiveTier(tx, current, dto.priceTier, false);
      } else if ((phase === 'paying' || phase === 'paused') && (dto.phase === undefined || dto.phase === phase) && dto.priceTier !== undefined) {
        await this.requireEffectiveTier(tx, current, dto.priceTier, true);
      }

      const fields = this.fieldChanges(dto, current);
      const hasFields = Object.keys(fields).length > 0;
      if (hasFields) await this.updateFields(tx, current, fields, actor, source);

      let claimed = false;
      if (dto.phase !== undefined && dto.phase !== current.phase) {
        claimed = await this.changePhase(tx, current, dto.phase, actor, source);
      } else if (dto.phase !== undefined && !hasFields) {
        throw new StatusUnchangedError(current.phase);
      }
      return { claimed, current };
    });

    // NACH dem Wechsel und AUSSERHALB seiner Transaktion: Ein hängender
    // SMTP-Server darf den Wechsel nicht offen halten, und ein gescheiterter
    // Versand darf ihn nicht zurückrollen.
    const intakeLink = claimed
      ? await this.intakeSend.send(current.companyId, current.company.name, current.company.contactEmail, actor, true, current.app.slug)
      : null;

    // Pause von Hand oder deren Aufhebung wirkt auch auf die Instanz (nach dem Wechsel, nie im Wechsel).
    if (dto.phase !== undefined) await this.pause?.syncInstance(id, actor);

    const row = await this.prisma.subscription.findUniqueOrThrow({
      where: { id },
      include: SUBSCRIPTION_INCLUDE,
    });
    return { ...asSubscription(await withTierLabel(this.prisma, row)), intakeLink };
  }

  /**
   * Verlängert die Testphase von Hand: überschreibt NUR `trialEndsAt`. Das
   * bedingte Update (Phase und altes Ende) macht den Wechsel rennsicher; die
   * Notiz an der Organisation und der Audit-Eintrag stehen in derselben Transaktion.
   */
  async extendTrial(
    id: string,
    dto: TrialExtensionDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<SubscriptionResponse & TrialExtensionNotice> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.subscription.findUnique({
        where: { id },
        select: { companyId: true, phase: true, trialEndsAt: true, app: { select: { slug: true } } },
      });
      if (!current) throw new SubscriptionNotFoundError();
      if (current.phase !== 'trial' || current.trialEndsAt === null) {
        throw new TrialExtensionNotAllowedError('Verlängern lässt sich nur eine laufende Testphase mit Enddatum.');
      }
      const old = dateStringFromDate(current.trialEndsAt);
      if (dto.trialEndsAt <= old) {
        throw new TrialExtensionNotAllowedError('Das neue Ende muss nach dem bisherigen Ende der Testphase liegen.');
      }
      if (dto.trialEndsAt <= today()) {
        throw new TrialExtensionNotAllowedError('Das neue Ende muss nach heute liegen.');
      }
      if (dto.trialEndsAt > datePlusDays(today(), 365)) {
        throw new TrialExtensionNotAllowedError('Das neue Ende darf höchstens 365 Tage in der Zukunft liegen.');
      }
      const { count } = await tx.subscription.updateMany({
        where: { id, phase: 'trial', trialEndsAt: current.trialEndsAt },
        data: { trialEndsAt: toDate(dto.trialEndsAt) },
      });
      if (count === 0) {
        throw new TrialExtensionNotAllowedError(
          'Die Testphase hat sich inzwischen geändert. Bitte neu laden.',
          HttpStatus.CONFLICT,
        );
      }
      const note = dto.note.trim();
      await writeSystemNote(
        tx,
        current.companyId,
        `Testphase verlängert: ${dayReadable(old)} → ${dayReadable(dto.trialEndsAt)} (App ${current.app.slug}): ${note}`,
      );
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.trialExtended,
          objectType: 'Subscription',
          objectId: id,
          beforeValue: { trialEndsAt: old },
          afterValue: { trialEndsAt: dto.trialEndsAt, reason: note, notifyCustomer: dto.notifyCustomer === true },
          ...source,
        },
        tx,
      );
    });
    const notice: TrialExtensionNotice =
      dto.notifyCustomer === true
        ? await this.notifyTrialExtended(id, dto.trialEndsAt, actor, source)
        : { notified: false, notifyReason: null };
    const row = await this.prisma.subscription.findUniqueOrThrow({ where: { id }, include: SUBSCRIPTION_INCLUDE });
    return { ...asSubscription(await withTierLabel(this.prisma, row)), ...notice };
  }

  /**
   * Teilt der Organisation das neue Ende der Testphase mit (Vorlage der App). Einmal je Abo und neuem Ende:
   * `MailDelivery.dedupeKey`; die Zeile entsteht vor dem Versand und steht danach als gesendet oder fehlgeschlagen im
   * Mail-Protokoll. Höchstens `TRIAL_EXTENDED_MAILS_PER_DAY` solche Mails je Abo und Tag. Wirft nie: die Verlängerung
   * gilt auch dann, wenn die Mail nicht hinausgeht; die Antwort sagt dann, warum nicht. Das Ergebnis steht im Audit-Log.
   */
  private async notifyTrialExtended(
    subscriptionId: string,
    newEnd: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<TrialExtensionNotice> {
    const notice = await this.sendTrialExtended(subscriptionId, newEnd);
    try {
      await this.audit.log({
        userId: actor.userId,
        actor: actor.name,
        action: AUDIT_ACTION.trialExtensionMail,
        objectType: 'Subscription',
        objectId: subscriptionId,
        afterValue: { notifyCustomer: true, notified: notice.notified, reason: notice.notifyReason },
        ...source,
      });
    } catch (exception) {
      this.logger.error(`Audit-Eintrag zur Verlängerungsmail von Abo ${subscriptionId} fehlt: ${String(exception)}`);
    }
    return notice;
  }

  private async sendTrialExtended(subscriptionId: string, newEnd: string): Promise<TrialExtensionNotice> {
    if (this.mail === undefined) return { notified: false, notifyReason: 'not_configured' };
    try {
      const row = await this.prisma.subscription.findUnique({
        where: { id: subscriptionId },
        select: { companyId: true, appId: true, app: { select: { slug: true } }, company: { select: { name: true, contactEmail: true } } },
      });
      const email = (row?.company.contactEmail ?? '').trim();
      if (row === null) return { notified: false, notifyReason: 'no_address' };
      if (email === '') return { notified: false, notifyReason: 'no_address' };
      const content = await this.mail.trialExtendedContent(row.company.name, dayReadable(newEnd), row.app.slug);
      // Zählen und Reservieren unter einer Sperre je Abo: zwei gleichzeitige Verlängerungen können sonst beide
      // „noch frei" sehen und das Tageslimit überschreiten.
      let reservation: { id: string } | 'limit' | 'already_sent';
      try {
        reservation = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'trial-extended:' + subscriptionId}))`;
          const sentToday = await tx.mailDelivery.count({
            where: {
              dedupeKey: { startsWith: `trial-extended:${subscriptionId}:` },
              createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
            },
          });
          if (sentToday >= TRIAL_EXTENDED_MAILS_PER_DAY) return 'limit' as const;
          return tx.mailDelivery.create({
            data: {
              companyId: row.companyId,
              appId: row.appId,
              recipientAddress: email,
              channel: 'transactional',
              subject: content.subject,
              contentSnapshot: content.text,
              deliveryStatus: 'sending',
              lastAttemptAt: new Date(),
              dedupeKey: `trial-extended:${subscriptionId}:${newEnd}`,
            },
            select: { id: true },
          });
        });
      } catch (exception) {
        if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2002') reservation = 'already_sent';
        else throw exception;
      }
      if (reservation === 'limit') return { notified: false, notifyReason: 'daily_limit' };
      if (reservation === 'already_sent') return { notified: false, notifyReason: 'already_sent' };
      try {
        await this.mail.sendTrialExtended(email, content, row.app.slug);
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
      return { notified: true, notifyReason: null };
    } catch (exception) {
      this.logger.error(
        `Mitteilung zur verlängerten Testphase von Abo ${subscriptionId} ging nicht hinaus: ${exception instanceof Error ? exception.message : String(exception)}`,
      );
      return { notified: false, notifyReason: 'send_failed' };
    }
  }

  /** Zeigt den abweichenden Betrag (Zeichenkette in Euro) — der Zugriff steht im Nachweis. */
  async amount(
    id: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<{ subscriptionId: string; customAmount: string | null }> {
    const row = await this.prisma.subscription.findUnique({
      where: { id },
      select: { id: true, customAmount: true },
    });
    if (!row) throw new SubscriptionNotFoundError();
    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.companyPaymentDetailsRead,
      objectType: 'Subscription',
      objectId: id,
      afterValue: { viewed: true },
      ...source,
    });
    return { subscriptionId: id, customAmount: row.customAmount?.toFixed(2) ?? null };
  }

  /** Setzt oder entfernt den abweichenden Betrag — nur über den Weg hinter dem zweiten Faktor. */
  async setAmount(
    id: string,
    dto: SubscriptionAmountDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<SubscriptionResponse> {
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Subscription" WHERE "id" = ${id} FOR UPDATE`;
      const before = await tx.subscription.findUnique({
        where: { id },
        include: SUBSCRIPTION_INCLUDE,
      });
      if (!before) throw new SubscriptionNotFoundError();
      // Fehlt der Betrag im Body, bleibt er; nur ein ausdrückliches `null` entfernt ihn.
      if (dto.customAmount === undefined) return before;
      const next = dto.customAmount === null ? null : dto.customAmount.toFixed(2);
      if ((before.customAmount?.toFixed(2) ?? null) === next) return before;
      // Ein zahlendes Abo braucht weiter etwas Abrechenbares: ohne Betrag eine AKTIVE Stufe der eigenen App am Abo. Eine
      // archivierte Stufe (Bestandsschutz) darf der Wegfall des Betrags nicht wieder in Kraft setzen.
      if (next === null && (before.phase === 'paying' || before.phase === 'paused') && !(await this.tierActive(tx, before.appId, before.priceTier))) {
        throw new PriceTierRequiredError();
      }
      const after = await tx.subscription.update({
        where: { id },
        data: { customAmount: next },
        include: SUBSCRIPTION_INCLUDE,
      });
      // Der Betrag steht bewusst nicht im Nachweis ([W3]): nur, dass er sich geändert hat.
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyPaymentDetailsUpdated,
          objectType: 'Subscription',
          objectId: id,
          afterValue: { changedFields: ['customAmount'] },
          ...source,
        },
        tx,
      );
      return after;
    });
    return asSubscription(await withTierLabel(this.prisma, row));
  }

  // ------------------------------------------------- Registrierung (öffentlicher Weg)
  //
  // Alles, was der Kunde über den öffentlichen Anfrageweg auslöst und das Personal freigibt, schreibt
  // hier: die Bestätigung der Adresse, der Start der Testphase, die Freigabe und die Absage. `exempt`
  // kommt darin nirgends vor – `performStatusChange` verweigert es jedem außer `manual` ohnehin.

  /**
   * Das Personal löst die Bestätigungsmail für ein Abo aus (Weg 2): Das Abo bleibt in seiner Phase und
   * steht „wartet auf Bestätigung", bis der Kunde den Link benutzt. Liefert den Klartext-Link-Token zum
   * Versand; ein früherer, unbenutzter Token wird damit ersetzt.
   */
  async issueConfirmation(
    id: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<{ token: string; kind: InquiryKind; companyId: string; companyName: string; email: string; appSlug: string }> {
    const current = await this.prisma.subscription.findUnique({
      where: { id },
      select: {
        phase: true,
        confirmedAt: true,
        registrationKind: true,
        companyId: true,
        app: { select: { slug: true } },
        company: { select: { name: true, contactEmail: true } },
      },
    });
    if (!current) throw new SubscriptionNotFoundError();
    if (current.phase !== 'inquiry' && current.phase !== 'demo') {
      throw new ConfirmationNotPossibleError('Eine Bestätigung lässt sich nur für Anfrage und Demo auslösen.');
    }
    if (current.confirmedAt !== null) {
      throw new ConfirmationNotPossibleError('Die Adresse ist für dieses Abo bereits bestätigt.');
    }
    const email = (current.company.contactEmail ?? '').trim();
    if (email === '') throw new ConfirmationNotPossibleError('Die Organisation hat keine Kontaktadresse.');

    const kind: InquiryKind = current.registrationKind ?? (current.phase === 'demo' ? 'demo' : 'trial');
    const { token, data } = newConfirmation();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Subscription" WHERE "id" = ${id} FOR UPDATE`;
      // Mindestabstand und Tagesgrenze je Abo (Zählung im Audit-Log) unter der Zeilensperre, damit parallele Aufrufe
      // nicht beide durchkommen; sonst ließe sich die Kundin mit Mails fluten.
      const issued = (since: number) =>
        tx.auditLog.count({
          where: {
            action: AUDIT_ACTION.registrationConfirmationRequested,
            objectId: id,
            timestamp: { gte: new Date(Date.now() - since) },
          },
        });
      if ((await issued(CONFIRM_MIN_GAP_MS)) > 0) {
        throw new ConfirmationThrottledError('Die Bestätigungsmail ging gerade erst hinaus. Bitte in zehn Minuten erneut versuchen.');
      }
      if ((await issued(24 * 60 * 60 * 1000)) >= CONFIRM_MAX_PER_DAY) {
        throw new ConfirmationThrottledError(`Für dieses Abo gingen heute schon ${CONFIRM_MAX_PER_DAY} Bestätigungsmails hinaus.`);
      }
      const { count } = await tx.subscription.updateMany({
        where: { id, confirmedAt: null },
        data: { registrationKind: kind, ...data },
      });
      if (count === 0) throw new ConfirmationNotPossibleError('Die Adresse ist für dieses Abo bereits bestätigt.');
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.registrationConfirmationRequested,
          objectType: 'Subscription',
          objectId: id,
          afterValue: { companyId: current.companyId, app: current.app.slug, kind, validDays: CONFIRM_VALID_DAYS },
          ...source,
        },
        tx,
      );
    });
    return {
      token,
      kind,
      companyId: current.companyId,
      companyName: current.company.name,
      email,
      appSlug: current.app.slug,
    };
  }

  /**
   * Der Klick auf den Link einer BEKANNTEN Adresse (Instanz-Vertrag 2: die Kontaktadresse ist der Schlüssel): erst jetzt wird
   * das Abo an die bestehende Organisation gehängt, und zwar schon bestätigt, denn der Klick ist die Bestätigung. Danach geht
   * es wie nach jeder Bestätigung weiter. `null`: der Link ist unbekannt, abgelaufen, schon benutzt oder das Abo gibt es bereits.
   */
  async confirmAttach(
    token: string,
    db: Prisma.TransactionClient,
    source: InquirySource,
    now: Date = new Date(),
  ): Promise<{ id: string; companyId: string; kind: InquiryKind; appSlug: string; companyName: string; email: string } | null> {
    const row = await db.emailConfirmation.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { company: { select: { name: true, contactEmail: true } } },
    });
    if (row === null || row.kind !== 'attach_subscription' || row.registrationKind === null) return null;
    const app = await db.app.findFirst({ where: { id: row.appId, active: true }, select: { slug: true } });
    if (app === null) return null;
    if (row.expiresAt.getTime() <= now.getTime()) return null;
    // Einmalig: nur wer die Zeile löscht, hängt an.
    const { count } = await db.emailConfirmation.deleteMany({ where: { id: row.id } });
    const existing = await db.subscription.findUnique({
      where: { companyId_appId: { companyId: row.companyId, appId: row.appId } },
      select: { id: true },
    });
    if (count !== 1 || existing !== null) return null;
    const created = await db.subscription.create({
      data: {
        companyId: row.companyId,
        appId: row.appId,
        phase: row.registrationKind === 'demo' ? 'demo' : 'inquiry',
        registrationKind: row.registrationKind,
        confirmedAt: now,
        ...(row.paymentInterval === null ? {} : { paymentInterval: row.paymentInterval }),
      },
      select: { id: true },
    });
    await this.audit.log(
      {
        userId: null,
        actor: 'registration',
        action: AUDIT_ACTION.registrationAttached,
        objectType: 'Subscription',
        objectId: created.id,
        afterValue: { companyId: row.companyId, app: app.slug, kind: row.registrationKind },
        ...source,
      },
      db,
    );
    return {
      id: created.id,
      companyId: row.companyId,
      kind: row.registrationKind,
      appSlug: app.slug,
      companyName: row.company.name,
      email: (row.company.contactEmail ?? '').trim(),
    };
  }

  /**
   * Löst den Bestätigungslink EIN: bedingtes Schreiben auf Hash, Ablauf und „noch unbestätigt" – von zwei
   * gleichzeitigen Klicks trifft genau einer. Unbekannt, abgelaufen und schon benutzt sind nicht zu
   * unterscheiden (`null`). Läuft in der Transaktion des Aufrufers, damit ein Fehlschlag danach den Link
   * nicht verbraucht zurücklässt.
   */
  async confirmRegistration(
    token: string,
    db: Prisma.TransactionClient,
    source: InquirySource,
    now: Date = new Date(),
  ): Promise<{ id: string; companyId: string; kind: InquiryKind; appSlug: string; companyName: string; email: string } | null> {
    const hash = hashToken(token);
    const row = await db.subscription.findUnique({
      where: { confirmTokenHash: hash },
      select: {
        id: true,
        companyId: true,
        registrationKind: true,
        confirmTokenExpiresAt: true,
        app: { select: { slug: true, active: true } },
        company: { select: { name: true, contactEmail: true } },
      },
    });
    if (row === null || row.registrationKind === null || !row.app.active) return null;
    if (row.confirmTokenExpiresAt === null || row.confirmTokenExpiresAt.getTime() <= now.getTime()) return null;
    const { count } = await db.subscription.updateMany({
      where: { id: row.id, confirmTokenHash: hash, confirmedAt: null },
      data: { confirmedAt: now, confirmTokenHash: null, confirmTokenExpiresAt: null },
    });
    if (count === 0) return null;
    await this.audit.log(
      {
        userId: null,
        actor: 'registration',
        action: AUDIT_ACTION.registrationConfirmed,
        objectType: 'Subscription',
        objectId: row.id,
        afterValue: { companyId: row.companyId, app: row.app.slug, kind: row.registrationKind },
        ...source,
      },
      db,
    );
    return {
      id: row.id,
      companyId: row.companyId,
      kind: row.registrationKind,
      appSlug: row.app.slug,
      companyName: row.company.name,
      email: (row.company.contactEmail ?? '').trim(),
    };
  }

  /**
   * Nach dem Erfassungsbogen einer bestätigten Testphase-Registrierung: Phase `trial`, Beginn heute,
   * Ende = heute + Testtage der App. `unchanged`, wenn nichts zu tun ist (nicht bestätigt, andere Art,
   * schon gewechselt) – dann darf auch keine Instanz entstehen.
   */
  async startTrialFromRegistration(id: string): Promise<'changed' | 'unchanged'> {
    const current = await this.prisma.subscription.findUnique({
      where: { id },
      select: {
        phase: true,
        confirmedAt: true,
        registrationKind: true,
        companyId: true,
        app: { select: { slug: true, trialDays: true } },
      },
    });
    if (
      !current ||
      current.confirmedAt === null ||
      current.registrationKind !== 'trial' ||
      (current.phase !== 'inquiry' && current.phase !== 'demo')
    ) {
      return 'unchanged';
    }
    const day = today();
    return performStatusChange(this.prisma, this.audit, {
      companyId: current.companyId,
      subscriptionId: id,
      fromStatus: current.phase,
      afterStatus: 'trial',
      action: AUDIT_ACTION.companyStatusChanged,
      trigger: 'registration',
      actor: 'registration',
      userId: null,
      introduction: 'Status gewechselt',
      reason: `App ${current.app.slug}, Testphase nach bestätigter Registrierung`,
      extraData: { startedAt: toDate(day), trialEndsAt: toDate(datePlusDays(day, current.app.trialDays)) },
    });
  }

  /**
   * Der Erfassungsbogen einer bestätigten, zahlenden Buchung ist da: das Abo wartet auf die Freigabe.
   * Bedingt und einmalig; die Phase bleibt `inquiry`, bis das Personal entscheidet.
   */
  async markAwaitingApproval(id: string): Promise<boolean> {
    const found = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.subscription.updateMany({
        where: { id, phase: 'inquiry', registrationKind: 'paid', confirmedAt: { not: null }, awaitingApproval: false },
        data: { awaitingApproval: true },
      });
      if (count === 0) return null;
      const row = await tx.subscription.findUniqueOrThrow({
        where: { id },
        select: { companyId: true, app: { select: { slug: true } } },
      });
      await writeSystemNote(tx, row.companyId, `Buchung ${row.app.slug}: Angaben eingegangen, wartet auf Freigabe`);
      await this.audit.log(
        {
          userId: null,
          actor: 'registration',
          action: AUDIT_ACTION.registrationAwaitingApproval,
          objectType: 'Subscription',
          objectId: id,
          afterValue: { companyId: row.companyId, app: row.app.slug },
        },
        tx,
      );
      return row;
    });
    return found !== null;
  }

  /**
   * Freigabe: genau einmal (Zeilensperre plus bedingtes Schreiben), danach Phase `paying`. Die Stufe (`priceTierKey`,
   * aktiv und aus der Preisliste der App dieses Abos) und die Phase werden in derselben Transaktion gesetzt; ohne
   * Stufe am Abo, im Aufruf und ohne abweichenden Betrag gibt es 422.
   */
  async approve(
    id: string,
    actor: Actor,
    source: InquirySource,
    priceTierKey?: string,
  ): Promise<{ companyId: string; appSlug: string }> {
    return this.decide(id, actor, source, 'paying', AUDIT_ACTION.registrationApproved, 'Buchung freigegeben', undefined, priceTierKey);
  }

  /** Ablehnung: genau einmal, danach Phase `ended` (die reguläre Löschfrist läuft ab dann). */
  async reject(id: string, actor: Actor, source: InquirySource, reason?: string): Promise<{ companyId: string; appSlug: string }> {
    return this.decide(id, actor, source, 'ended', AUDIT_ACTION.registrationRejected, 'Buchung abgelehnt', reason);
  }

  private async decide(
    id: string,
    actor: Actor,
    source: InquirySource,
    target: 'paying' | 'ended',
    action: (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION],
    introduction: string,
    reason?: string,
    priceTierKey?: string,
  ): Promise<{ companyId: string; appSlug: string }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Subscription" WHERE "id" = ${id} FOR UPDATE`;
      const current = await tx.subscription.findUnique({
        where: { id },
        select: { companyId: true, appId: true, priceTier: true, customAmount: true, app: { select: { slug: true } } },
      });
      if (!current) throw new SubscriptionNotFoundError();
      const { count } = await tx.subscription.updateMany({
        where: { id, awaitingApproval: true, phase: 'inquiry' },
        data: { awaitingApproval: false },
      });
      if (count === 0) throw new NotAwaitingApprovalError();
      // Bei einem Fehler unten rollt die Transaktion alles zurück: der Zustand bleibt unverändert.
      const chosenTier = (priceTierKey ?? '').trim();
      if (target === 'paying') {
        if (chosenTier === '' && !(await this.tierActive(tx, current.appId, current.priceTier)) && current.customAmount === null) {
          throw new PriceTierRequiredError();
        }
        if (chosenTier !== '') {
          const known = await tx.priceTier.findFirst({
            where: { appId: current.appId, key: chosenTier, archivedAt: null },
            select: { key: true },
          });
          if (known === null) throw new PriceTierUnknownError(chosenTier);
        }
      }
      const result = await performStatusChange(tx, this.audit, {
        companyId: current.companyId,
        subscriptionId: id,
        fromStatus: 'inquiry',
        afterStatus: target,
        action: AUDIT_ACTION.companyStatusChanged,
        trigger: 'manual',
        actor: actor.name,
        userId: actor.userId,
        introduction,
        reason: `App ${current.app.slug}`,
        extraData: target === 'paying' ? { startedAt: toDate(today()), ...(chosenTier !== '' ? { priceTier: chosenTier } : {}) } : {},
        source,
      });
      if (result === 'unchanged') throw new NotAwaitingApprovalError();
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action,
          objectType: 'Subscription',
          objectId: id,
          // Die Begründung der Absage steht nur hier (nie in Notiz oder Mail).
          afterValue: { companyId: current.companyId, app: current.app.slug, ...(reason?.trim() ? { reason: reason.trim() } : {}) },
          ...source,
        },
        tx,
      );
      return { companyId: current.companyId, appSlug: current.app.slug };
    });
  }

  // ----------------------------------------------------------------- intern

  /**
   * Die WIRKSAME Stufe (neuer Schlüssel, sonst die am Abo) muss aktiv sein und zur App gehören; ein abweichender Betrag
   * ersetzt sie. Ein neu gesetzter, unbrauchbarer Schlüssel ist 400, eine fehlende oder unbrauchbare vorhandene Stufe 422.
   */
  private async requireEffectiveTier(
    tx: Prisma.TransactionClient,
    current: { appId: string; priceTier: string | null; customAmount: unknown },
    next: string | null | undefined,
    keepArchived: boolean,
  ): Promise<void> {
    const effective = ((next !== undefined ? next : current.priceTier) ?? '').trim();
    if (effective !== '' && (keepArchived ? await this.ownTier(tx, current.appId, effective) : await this.tierActive(tx, current.appId, effective))) return;
    if ((next ?? '').trim() !== '') throw new PriceTierUnknownError(next!.trim());
    if (current.customAmount === null) throw new PriceTierRequiredError();
  }

  /** Gehört `key` zur Preisliste dieser App — auch archiviert (Bestandsschutz)? */
  private async ownTier(db: Prisma.TransactionClient, appId: string, key: string): Promise<boolean> {
    return (await db.priceTier.count({ where: { appId, key } })) > 0;
  }

  /** Ist `key` eine aktive (nicht archivierte) Stufe der Preisliste dieser App? */
  private async tierActive(db: Prisma.TransactionClient, appId: string, key: string | null): Promise<boolean> {
    if ((key ?? '').trim() === '') return false;
    return (await db.priceTier.count({ where: { appId, key: key as string, archivedAt: null } })) > 0;
  }

  private async requireCompany(id: string): Promise<void> {
    const present = await this.prisma.company.findUnique({ where: { id }, select: { id: true } });
    if (!present) throw new CompanyNotFoundError();
  }

  /** Aktive App nach Slug; ohne Slug die Standard-App (UI 2.0: App-Auswahl). */
  private async appBySlug(slug: string | undefined) {
    await this.apps.ready();
    const wanted = slug ?? this.manifest?.defaultApp?.product.slug;
    const app =
      wanted !== undefined
        ? await this.prisma.app.findFirst({ where: { slug: wanted, active: true } })
        : await this.prisma.app.findFirst({ where: { active: true }, orderBy: { slug: 'asc' } });
    if (!app) throw new AppNotFoundError(wanted ?? '');
    return app;
  }

  /** Die geänderten Nicht-Phasen-Felder als Prisma-Daten (leer = nichts zu tun). */
  private fieldChanges(
    dto: SubscriptionUpdateDto,
    current: { startedAt: Date | null; trialEndsAt: Date | null; app: { trialDays: number } },
  ): Prisma.SubscriptionUncheckedUpdateInput {
    const data: Prisma.SubscriptionUncheckedUpdateInput = {};
    if (dto.priceTier !== undefined) {
      // Eine leere Preisstufe ist keine Preisstufe: sonst gilt sie als vereinbarter Preis.
      data.priceTier = dto.priceTier === null || dto.priceTier.trim() === '' ? null : dto.priceTier;
    }
    if (dto.paymentInterval !== undefined) data.paymentInterval = dto.paymentInterval;
    if (dto.startedAt !== undefined) {
      data.startedAt = dto.startedAt === null ? null : toDate(dto.startedAt);
      // Das Ende der Testphase folgt dem Beginn (Dauer der App), sofern es nicht ausdrücklich genannt ist.
      if (dto.trialEndsAt === undefined) {
        data.trialEndsAt =
          dto.startedAt === null ? null : toDate(datePlusDays(dto.startedAt, current.app.trialDays));
      }
    }
    if (dto.trialEndsAt !== undefined) {
      data.trialEndsAt = dto.trialEndsAt === null ? null : toDate(dto.trialEndsAt);
    }
    return data;
  }

  private async updateFields(
    tx: Prisma.TransactionClient,
    current: { id: string; companyId: string; appId: string },
    data: Prisma.SubscriptionUncheckedUpdateInput,
    actor: Actor,
    source: InquirySource,
  ): Promise<void> {
    const { id, companyId, appId } = current;
    const before = await tx.subscription.findUniqueOrThrow({ where: { id } });
    const nextTier = data.priceTier;
    // TOLERANT bei Altwerten: geprüft wird nur, was neu gesetzt wird.
    if (
      typeof nextTier === 'string' &&
      nextTier !== before.priceTier &&
      this.priceConfig &&
      !this.priceConfig.isActive(nextTier, appId)
    ) {
      throw new PriceTierUnknownError(nextTier);
    }
    // GEPRÜFT WIRD GEGEN DEN ZUSTAND NACH DER ÄNDERUNG: „monatlich nur per Lastschrift".
    if (data.paymentInterval !== undefined) {
      const company = await tx.company.findUnique({
        where: { id: companyId },
        select: { paymentMethod: true },
      });
      checkPaymentPairing(data.paymentInterval as never, company?.paymentMethod);
    }
    const after = await tx.subscription.update({ where: { id }, data });
    const shown = (row: typeof before) => ({
      priceTier: row.priceTier,
      paymentInterval: row.paymentInterval,
      startedAt: row.startedAt ? dateStringFromDate(row.startedAt) : null,
      trialEndsAt: row.trialEndsAt ? dateStringFromDate(row.trialEndsAt) : null,
    });
    const old = shown(before);
    const now = shown(after);
    const changed = (Object.keys(now) as (keyof typeof now)[]).filter((k) => old[k] !== now[k]);
    if (changed.length === 0) return;
    await this.audit.log(
      {
        userId: actor.userId,
        actor: actor.name,
        action: AUDIT_ACTION.subscriptionUpdated,
        objectType: 'Subscription',
        objectId: id,
        beforeValue: Object.fromEntries(changed.map((k) => [k, old[k]])),
        afterValue: Object.fromEntries(changed.map((k) => [k, now[k]])),
        ...source,
      },
      tx,
    );
  }

  /**
   * Phasenwechsel von Hand.
   *
   * DER AUFNAHMELINK GEHT GENAU EINMAL HINAUS [A.35]: Auslöser ist der Wechsel
   * eines Abos auf `trial`. Der Riegel ist `Company.intakeLinkSentAt`, nicht die
   * Phase (es gibt keine Vorwärts-Regel), und er wird in DERSELBEN Transaktion
   * wie der Wechsel bedingt gesetzt: Zwei gleichzeitige Wechsel lösen nie zwei
   * Mails aus. Ohne Adresse geht nichts hinaus, und der Riegel bleibt offen.
   */
  private async changePhase(
    tx: Prisma.TransactionClient,
    current: {
      id: string;
      companyId: string;
      phase: SubscriptionPhase;
      app: { slug: string; demoEnabled: boolean };
      company: { name: string; contactEmail: string | null; intakeLinkSentAt: Date | null };
    },
    target: SubscriptionPhase,
    actor: Actor,
    source: InquirySource,
  ): Promise<boolean> {
    if (target === 'demo' && !current.app.demoEnabled) throw new DemoDisabledError(current.app.slug);
    const linkDue =
      target === 'trial' &&
      current.company.intakeLinkSentAt === null &&
      (current.company.contactEmail ?? '').trim() !== '';
    let claimed = false;
    const result = await performStatusChange(tx, this.audit, {
      companyId: current.companyId,
      subscriptionId: current.id,
      fromStatus: current.phase,
      afterStatus: target,
      action: AUDIT_ACTION.companyStatusChanged,
      trigger: 'manual',
      actor: actor.name,
      userId: actor.userId,
      introduction: 'Status gewechselt',
      reason: `App ${current.app.slug}`,
      inTransaction: linkDue
        ? async (tx) => {
            const { count } = await tx.company.updateMany({
              where: { id: current.companyId, intakeLinkSentAt: null },
              data: { intakeLinkSentAt: new Date() },
            });
            claimed = count === 1;
          }
        : undefined,
      source,
    });
    if (result === 'unchanged') throw new StatusUnchangedError(current.phase);
    return claimed;
  }
}

function isUniqueViolation(exception: unknown): boolean {
  return exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2002';
}
