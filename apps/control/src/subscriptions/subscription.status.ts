import type { SubscriptionPhase } from '.prisma/control-client';

/** Alle Phasen eines Abos, in der Reihenfolge des Enums im Schema. */
export const SUBSCRIPTION_PHASES: readonly SubscriptionPhase[] = [
  'inquiry',
  'demo',
  'trial',
  'paying',
  'paused',
  'exempt',
  'ended',
];

/** Phasen, in denen ein Abo Rechnungen bekommen darf; bei `ended` ist die Schlussrechnung nach dem Ende zulässig. */
export const BILLABLE_PHASES: readonly SubscriptionPhase[] = SUBSCRIPTION_PHASES.filter((p) =>
  ['paying', 'paused', 'ended'].includes(p),
);

/** Die einzigen Phasen, in die ein Mensch ein pausiertes Abo setzen darf; alles andere hebt die Zahlung automatisch auf. */
export const MANUAL_EXITS_FROM_PAUSE: readonly SubscriptionPhase[] = ['ended', 'exempt'];

/**
 * Rangfolge für den abgeleiteten Organisationsstatus: Die erste Phase, die in
 * den Abos vorkommt, ist der Status. `paused` steht hinter `paying`: eine Organisation mit einem
 * zahlenden und einem pausierten Abo gilt als zahlend. `ended` steht zuletzt — eine Organisation
 * mit einem beendeten und einem laufenden Abo ist nicht beendet.
 */
const STATUS_RANK: readonly SubscriptionPhase[] = [
  'paying',
  'paused',
  'exempt',
  'trial',
  'demo',
  'inquiry',
  'ended',
];

/**
 * Der Status einer Organisation. Er ist KEINE Spalte, sondern wird aus den
 * Phasen ihrer Abos abgeleitet; ohne Abo gilt `inquiry`.
 */
export function derivedStatus(
  subscriptions: readonly { phase: SubscriptionPhase }[],
): SubscriptionPhase {
  return (
    STATUS_RANK.find((phase) => subscriptions.some((s) => s.phase === phase)) ??
    'inquiry'
  );
}

/** Auswahl, die eine Organisation für `derivedStatus` und `lastStatusChangeAt` mitladen muss. */
export const STATUS_SELECT = {
  subscriptions: { select: { phase: true, lastPhaseChangeAt: true } },
} as const;

/** Jüngster Phasenwechsel über alle Abos (Tagesdatum als `Date`) — `null`, wenn es noch keinen gab. */
export function lastChange(
  subscriptions: readonly { lastPhaseChangeAt: Date | null }[],
): Date | null {
  return subscriptions.reduce<Date | null>(
    (latest, s) =>
      s.lastPhaseChangeAt !== null && (latest === null || s.lastPhaseChangeAt > latest)
        ? s.lastPhaseChangeAt
        : latest,
    null,
  );
}
