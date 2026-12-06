import type { Prisma, SubscriptionPhase } from '.prisma/control-client';
import { today, toDate } from '@saas-instant/shared';
import type { AuditAction, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { dayReadable } from '../common/calendar';
import { writeSystemNote } from '../notes/system-note';
import type { PrismaService } from '../prisma/prisma.service';
import { ExemptOnlyManualError } from '../subscriptions/subscription.errors';
import { STATUS_LABEL } from './status-label';

/**
 * Ein Phasenwechsel eines Abos, wie ihn Hand und Zeitplan gleichermaßen
 * auslösen. Notiz und Audit-Eintrag hängen an der Organisation (sie bleibt der
 * Ort des Verlaufs), die Phase am Abo.
 */
export interface StatusChange {
  companyId: string;
  subscriptionId: string;
  /**
   * ERWARTETER Ist-Stand. Er ist die Bedingung des Schreibvorgangs, nicht bloß
   * eine Information: stimmt er nicht mehr, passiert nichts.
   */
  fromStatus: SubscriptionPhase;
  afterStatus: SubscriptionPhase;
  action: AuditAction;
  /**
   * Wer den Wechsel auslöst. NUR `manual` (angemeldetes Personal über den Abo-Endpunkt)
   * darf auf `exempt` wechseln; Zeitplan und alle anderen Dienste nie. `registration`: der Kunde hat
   * über den öffentlichen Weg seine Adresse bestätigt und den Erfassungsbogen abgeschickt (Testphase).
   */
  trigger: 'manual' | 'schedule' | 'registration' | 'payment';
  actor: string;
  userId: string | null;
  /** Optionaler Zusatz für die Notiz, z. B. „14 Tage nach Instanzstart". */
  reason?: string;
  /** Vorsatz der Notiz. Von Hand „Status gewechselt", automatisch anders. */
  introduction: string;
  /** Weitere Felder des Abos, die IM SELBEN bedingten Schreibvorgang gesetzt werden. */
  extraData?: Omit<Prisma.SubscriptionUncheckedUpdateManyInput, 'phase'>;
  /**
   * Läuft in derselben Transaktion NACH dem Wechsel — nur, wenn er stattfand.
   *
   * Gebraucht für den Riegel des Aufnahmelinks (`Company.intakeLinkSentAt`): Er
   * darf nicht in einem zweiten, unabhängigen UPDATE landen, sonst könnten zwei
   * gleichzeitige Wechsel zwei Mails auslösen.
   */
  inTransaction?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Läuft in derselben Transaktion VOR dem Wechsel; `false` heißt: Voraussetzung entfallen, nichts wird geschrieben. */
  guard?: (tx: Prisma.TransactionClient) => Promise<boolean>;
  source?: InquirySource;
}

export type StatusChangeResult = 'changed' | 'unchanged';

/**
 * Vollzieht EINEN Statuswechsel: Status, systemerzeugte Notiz und
 * Audit-Eintrag — in einer Transaktion, oder gar nicht.
 *
 * WARUM EIN BEDINGTES UPDATE UND KEIN „lesen, prüfen, schreiben":
 * Der Zeitplan darf mehrmals am Tag laufen, und die Verwaltung kann von zwei
 * Browsern zugleich bedient werden. Ohne Bedingung schrieben zwei gleichzeitige
 * Wechsel denselben Status zweimal — und hinterließen ZWEI systemerzeugte
 * Notizen und zwei Audit-Einträge für einen einzigen fachlichen Vorgang. Die
 * Bedingung `status = vonStatus` ist der Engpass: Postgres serialisiert die
 * beiden UPDATE auf dieselbe Zeile, der zweite liest anschließend den bereits
 * geänderten Stand und trifft nichts mehr (`count === 0`).
 *
 * Die Invariante betrifft genau EINE Zeile — deshalb reicht das bedingte
 * UPDATE und es braucht kein `SELECT … FOR UPDATE`.
 *
 * Liefert `unchanged`, wenn der Wechsel schon vollzogen war. Das ist kein
 * Fehler, sondern die Idempotenz des Zeitplans.
 */
export async function performStatusChange(
  prisma: PrismaService | Prisma.TransactionClient,
  audit: AuditService,
  change: StatusChange,
): Promise<StatusChangeResult> {
  if (change.afterStatus === 'exempt' && change.trigger !== 'manual') throw new ExemptOnlyManualError();
  if (change.fromStatus === change.afterStatus) return 'unchanged';
  const day = today();

  const work = async (tx: Prisma.TransactionClient): Promise<StatusChangeResult> => {
    if (change.guard !== undefined && !(await change.guard(tx))) return 'unchanged';
    const { count } = await tx.subscription.updateMany({
      where: { id: change.subscriptionId, phase: change.fromStatus },
      data: {
        // Jeder Wechsel hebt den Vermerk „automatisch pausiert" auf; nur der Zeitplan setzt ihn über `extraData` neu.
        pausedAutomatically: false,
        // Zuerst, damit `phase` auch zur Laufzeit nie aus `extraData` kommen kann (Umgehung der exempt-Schranke).
        ...(change.extraData ?? {}),
        phase: change.afterStatus,
        lastPhaseChangeAt: toDate(day),
        // Die Löschfrist läuft ab dem Wechsel auf `ended`; jeder Wechsel weg davon setzt sie zurück.
        endedAt: change.afterStatus === 'ended' ? toDate(day) : null,
      },
    });
    if (count === 0) return 'unchanged';
    await change.inTransaction?.(tx);

    await writeSystemNote(
      tx,
      change.companyId,
      noteText(change, day),
      day,
    );
    await audit.log(
      {
        userId: change.userId,
        actor: change.actor,
        action: change.action,
        objectType: 'Company',
        objectId: change.companyId,
        beforeValue: { status: change.fromStatus, subscriptionId: change.subscriptionId },
        afterValue: {
          status: change.afterStatus,
          subscriptionId: change.subscriptionId,
          lastStatusChangeAt: day,
          ...(change.reason ? { reason: change.reason } : {}),
        },
        ip: change.source?.ip ?? null,
        userAgent: change.source?.userAgent ?? null,
      },
      tx,
    );
    return 'changed';
  };
  // Innerhalb einer äußeren Transaktion (Abo ändern) läuft der Wechsel in ihr mit.
  return '$transaction' in prisma ? prisma.$transaction(work) : work(prisma);
}

/** „Status gewechselt: Anfrage → Testphase, 31.08.2026 (14 Tage nach Instanzstart)" */
export function noteText(change: StatusChange, day: string): string {
  const core =
    `${change.introduction}: ${STATUS_LABEL[change.fromStatus]} → ` +
    `${STATUS_LABEL[change.afterStatus]}, ${dayReadable(day)}`;
  return change.reason ? `${core} (${change.reason})` : core;
}
