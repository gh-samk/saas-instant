import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Prisma, SubscriptionPhase } from '.prisma/control-client';
import { today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { performStatusChange } from '../companies/status-change';
import { PrismaService } from '../prisma/prisma.service';
import { PauseService } from '../subscriptions/pause.service';
import { TrialReminderService } from '../subscriptions/trial-reminder.service';

/** Ein fälliger Wechsel, bevor er vollzogen ist. */
interface Due {
  companyId: string;
  subscriptionId: string;
  name: string;
  fromStatus: SubscriptionPhase;
  afterStatus: SubscriptionPhase;
  reason: string;
  /** Weitere Felder des Abos im selben Schreibvorgang (Vermerk „automatisch pausiert"). */
  extraData?: { pausedAutomatically: true };
  /** Prüft in der Schreib-Transaktion unter Sperre, ob der Grund noch besteht (Wettlauf mit einer Zahlung). */
  guard?: (tx: Prisma.TransactionClient) => Promise<boolean>;
}

export interface ScheduleResult {
  day: string;
  checked: number;
  changed: number;
  /** Schon vollzogen — der Normalfall beim zweiten Lauf desselben Tages. */
  skipped: number;
  error: number;
}

/**
 * DER ERSTE AUTOMATISCHE SCHREIBVORGANG IM CRM.
 *
 * Ein Wechsel, OHNE GELDFOLGE — und das ist die Bedingung, unter der R5 ihn
 * überhaupt erlaubt:
 *
 * - `trial` → `paying` je ABO, wenn seine Testphase (`trialEndsAt`, Dauer aus
 *   `App.trialDays`) vorbei ist. Die Phase sagt, dass die Testphase vorbei ist. Er stellt nichts in Rechnung: eine
 *   Rechnung entsteht ausschließlich durch eine Handlung.
 *
 * - `paying` → `paused`, wenn eine Rechnung der App seit 14 Tagen überfällig ist, und zurück auf `paying`, wenn
 *   keine mehr überfällig ist (`PauseService`). Die Instanz wird dabei gestoppt beziehungsweise gestartet; die Daten
 *   bleiben. Auch das hat keine Geldfolge.
 *
 * Alles mit Geldfolge wird VORGESCHLAGEN, nicht vollzogen — dafür ist das
 * Modul `tasks` da (R5).
 *
 * DREI EIGENSCHAFTEN, die der Auftrag verlangt und die einzeln geprüft werden:
 * 1. IDEMPOTENT. Der Lauf darf mehrmals am Tag stattfinden. Der Schreibvorgang
 *    ist bedingt (`status = vonStatus`), ein zweiter Lauf trifft nichts mehr.
 * 2. KEIN ABBRUCH. Ein Fehler bei einer Organisation wird gezählt und
 *    protokolliert; die übrigen laufen weiter.
 * 3. NACHVOLLZIEHBAR. Jeder Wechsel hinterlässt eine systemerzeugte Notiz und
 *    einen Audit-Eintrag mit Vorher/Nachher.
 */
@Injectable()
export class ScheduleService {
  private readonly logger = new Logger(ScheduleService.name);
  /**
   * Läuft gerade ein Durchgang?
   *
   * Schützt gegen ÜBERLAPPUNG im selben Prozess (langer Lauf, nächster Auslöser
   * kommt schon). Gegen zwei PROZESSE schützt er nicht — dagegen schützt das
   * bedingte Schreiben, und das ist die eigentliche Absicherung.
   */
  private runs = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    /** Pausiert und hebt Pausen auf; ohne ihn (Prüfläufe) entfällt dieser Teil des Laufs. */
    @Optional() private readonly pause?: PauseService,
    /** Erinnerungen vor dem Ende der Testphase; ohne ihn (Prüfläufe) entfallen sie. */
    @Optional() private readonly reminders?: TrialReminderService,
  ) {}

  /** Täglich um 3 Uhr — außerhalb der Arbeitszeit der Betreiberin. */
  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'schedule-daily' })
  async dailyRun(): Promise<void> {
    if (this.config.get<string>('CONTROL_SCHEDULE_ENABLED', 'ja') === 'nein') {
      this.logger.log('Zeitplan ist abgeschaltet (CONTROL_SCHEDULE_ENABLED=nein).');
      return;
    }
    if (this.runs) {
      this.logger.warn('Vorheriger Zeitplan-Lauf ist noch nicht fertig.');
      return;
    }
    this.runs = true;
    try {
      await this.runFrom({ actor: 'schedule', userId: null });
    } finally {
      this.runs = false;
    }
  }

  /**
   * Führt einen Durchgang aus.
   *
   * Öffentlich, damit sich der Lauf auch von Hand auslösen lässt (Endpunkt
   * `POST /api/zeitplan/lauf`) — sonst wäre er nur einmal am Tag prüfbar.
   */
  async runFrom(
    trigger: { actor: string; userId: string | null },
    source?: InquirySource,
  ): Promise<ScheduleResult> {
    const day = today();
    const actor = { userId: trigger.userId, name: trigger.actor };
    const due = await this.due(day);
    let changed = 0;
    let skipped = 0;
    let error = 0;

    for (const entry of due) {
      try {
        const result = await performStatusChange(this.prisma, this.audit, {
          companyId: entry.companyId,
          subscriptionId: entry.subscriptionId,
          fromStatus: entry.fromStatus,
          afterStatus: entry.afterStatus,
          action: AUDIT_ACTION.companyStatusAutomatic,
          trigger: 'schedule',
          actor: trigger.actor,
          userId: trigger.userId,
          introduction: 'Status automatisch gewechselt',
          reason: entry.reason,
          extraData: entry.extraData,
          guard: entry.guard,
          source,
        });
        if (result === 'changed') await this.pause?.syncInstance(entry.subscriptionId, actor);
        if (result === 'changed' && entry.afterStatus === 'paused') await this.pause?.notifyPaused(entry.subscriptionId);
        if (result === 'changed') changed += 1;
        else skipped += 1;
      } catch (exception) {
        // EIN Fehler darf die übrigen nicht mitreißen: sonst bliebe nach der
        // ersten kaputten Organisation der Rest des Bestands ungeprüft liegen,
        // und zwar jede Nacht wieder.
        error += 1;
        const reason =
          exception instanceof Error ? exception.message : String(exception);
        this.logger.error(
          `Phasenwechsel für Abo ${entry.subscriptionId} der Organisation ${entry.companyId} ` +
            `(${entry.name}) fehlgeschlagen: ${reason}`,
        );
      }
    }

    // Holt nach, was einen früheren Lauf nicht erreichte (Anbieter war nicht erreichbar).
    await this.pause?.syncAll(actor);
    // Ein Fehler beim Versand (z. B. Postausgang) darf den Lauf nicht entwerten: der Rest ist erledigt und protokolliert.
    await this.reminders?.sendDue().catch((exception: unknown) =>
      this.logger.error(`Erinnerungen zur Testphase fehlgeschlagen: ${exception instanceof Error ? exception.message : String(exception)}`),
    );

    const result: ScheduleResult = {
      day,
      checked: due.length,
      changed,
      skipped,
      error,
    };
    this.logger.log(
      `Zeitplan ${day}: ${due.length} fällig, ${changed} gewechselt, ` +
        `${skipped} bereits erledigt, ${error} Fehler.`,
    );
    // Der Abschlusseintrag ist eine ZUSAMMENFASSUNG, kein Nachweis: Jeder
    // einzelne Wechsel steht bereits mit Vorher/Nachher im Audit-Log, und zwar
    // in derselben Transaktion wie die Änderung selbst. Scheitert nur diese
    // Zusammenfassung, wäre es falsch, den ganzen Lauf als gescheitert zu
    // melden — die Arbeit ist getan und protokolliert ([H3]).
    try {
      await this.audit.log({
        userId: trigger.userId,
        actor: trigger.actor,
        action: AUDIT_ACTION.scheduleRun,
        objectType: 'Schedule',
        objectId: null,
        afterValue: result,
        ip: source?.ip ?? null,
        userAgent: source?.userAgent ?? null,
      });
    } catch (exception) {
      const reason =
        exception instanceof Error ? exception.message : String(exception);
      this.logger.error(
        `Zusammenfassung des Zeitplan-Laufs konnte nicht protokolliert ` +
          `werden: ${reason}. Die einzelnen Wechsel stehen im Audit-Log.`,
      );
    }
    return result;
  }

  /**
   * Sammelt die fälligen Wechsel — HÖCHSTENS EINER JE ABO UND LAUF.
   *
   * OHNE PREISVEREINBARUNG KEIN WECHSEL AUF `paying` ([H1]).
   *
   * Der Wechsel ist heute folgenlos — das ist die Bedingung, unter der R5 ihn
   * erlaubt. Aber `paying` ist der Status, auf dem die Rechnungen aufsetzen.
   * Ohne Preisstufe und ohne abweichenden Betrag wäre er eine Behauptung ohne
   * Grundlage. Solche Abos übergeht der Zeitplan;
   * `tasks/sources/price-missing` meldet sie stattdessen — vorgeschlagen
   * statt vollzogen, genau wie R5 es verlangt.
   */
  private async due(day: string): Promise<Due[]> {
    const toPaying = await this.prisma.subscription.findMany({
      where: {
        phase: 'trial',
        trialEndsAt: { not: null, lte: toDate(day) },
        OR: [
          { priceTier: { not: null }, NOT: { priceTier: '' } },
          { customAmount: { not: null } },
        ],
      },
      select: {
        id: true,
        companyId: true,
        phase: true,
        appId: true,
        priceTier: true,
        customAmount: true,
        app: { select: { slug: true, trialDays: true } },
        company: { select: { name: true } },
      },
    });

    // Die Stufe zählt nur, wenn sie aktiv ist und zur App des Abos gehört (sonst wie ohne Stufe: kein Wechsel, Aufgabe).
    const keyed = toPaying.filter((r) => r.customAmount === null);
    const active = keyed.length === 0
      ? []
      : await this.prisma.priceTier.findMany({
          where: { archivedAt: null, OR: keyed.map((r) => ({ appId: r.appId, key: r.priceTier as string })) },
          select: { appId: true, key: true },
        });
    const activeKeys = new Set(active.map((t) => `${t.appId}\u0000${t.key}`));
    const ready = toPaying.filter((r) => r.customAmount !== null || activeKeys.has(`${r.appId}\u0000${r.priceTier}`));

    const entries: Due[] = ready.map((row) => ({
      companyId: row.companyId,
      subscriptionId: row.id,
      name: row.company.name,
      fromStatus: row.phase,
      afterStatus: 'paying' as const,
      reason: `${row.app.trialDays} Tage nach dem Instanzstart (App ${row.app.slug})`,
    }));
    return [...entries, ...((await this.pause?.changes()) ?? [])];
  }
}
