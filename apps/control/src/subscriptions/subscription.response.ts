import type { InquiryKind, InstanceStatus, PaymentInterval, SubscriptionPhase } from '.prisma/control-client';
import { dateStringFromDate } from '@saas-instant/shared';
import type { DbClient } from '../prisma/db-client';

/**
 * Ein Abo (Organisation x App), wie es über die API geht. Tagesdaten als
 * `YYYY-MM-DD`. Der abweichende Betrag steht NICHT hier (nur `customAmountSet`):
 * er läuft über den Zahlungsdaten-Weg hinter dem zweiten Faktor.
 */
export interface SubscriptionResponse {
  id: string;
  companyId: string;
  appId: string;
  appSlug: string;
  appName: string;
  phase: SubscriptionPhase;
  startedAt: string | null;
  trialEndsAt: string | null;
  priceTier: string | null;
  /** Bezeichnung dieser Stufe aus der Preisliste der App (auch einer archivierten); `null` ohne Stufe oder ohne passende Zeile. */
  priceTierLabel: string | null;
  /** Ist die Stufe aktiv und aus der Preisliste der App dieses Abos? `null` ohne Stufe; `false` bei archivierter oder fremder Stufe. */
  priceTierActive: boolean | null;
  paymentInterval: PaymentInterval | null;
  customAmountSet: boolean;
  lastPhaseChangeAt: string | null;
  endedAt: string | null;
  awaitingApproval: boolean;
  /** Was der Kunde gebucht/angefragt hat (öffentlicher Anfrageweg); `null` bei einem allein geführten Abo. */
  registrationKind: InquiryKind | null;
  /** Wartet auf die Bestätigung der Adresse durch den Kunden (Link in der Mail). */
  awaitingConfirmation: boolean;
  /** Status der Instanz dieses Abos — `null`, wenn es keine gibt. */
  instanceStatus: InstanceStatus | null;
  /**
   * Subdomain der Instanz; `null` ohne Instanz und bei einer gelöschten (die Subdomain ist dann wieder frei). Die volle
   * Adresse (`url`) steht in `GET /api/instances?companyId=`, weil sie von der Domain-Vorgabe der App abhängt.
   */
  instanceSubdomain: string | null;
  /** Tag, an dem die Instanz endgültig gelöscht wurde (Eckdatensatz bleibt); sonst `null`. */
  instanceDeletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Was `asSubscription` aus der Datenbank braucht (`include: SUBSCRIPTION_INCLUDE`). */
export const SUBSCRIPTION_INCLUDE = {
  app: { select: { slug: true, name: true } },
  instance: { select: { status: true, deletedAt: true, subdomain: true } },
} as const;

export interface SubscriptionRow {
  id: string;
  companyId: string;
  appId: string;
  app: { slug: string; name: string };
  instance: { status: InstanceStatus; deletedAt?: Date | null; subdomain?: string } | null;
  phase: SubscriptionPhase;
  startedAt: Date | null;
  trialEndsAt: Date | null;
  priceTier: string | null;
  /** Von `withTierLabels` gesetzt; fehlt es, bleibt die Bezeichnung in der Antwort `null`. */
  priceTierLabel?: string | null;
  priceTierActive?: boolean | null;
  paymentInterval: PaymentInterval | null;
  customAmount: unknown;
  lastPhaseChangeAt: Date | null;
  endedAt: Date | null;
  awaitingApproval: boolean;
  registrationKind: InquiryKind | null;
  confirmTokenHash: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const day = (value: Date | null): string | null =>
  value === null ? null : dateStringFromDate(value);

export function asSubscription(row: SubscriptionRow): SubscriptionResponse {
  return {
    id: row.id,
    companyId: row.companyId,
    appId: row.appId,
    appSlug: row.app.slug,
    appName: row.app.name,
    phase: row.phase,
    startedAt: day(row.startedAt),
    trialEndsAt: day(row.trialEndsAt),
    priceTier: row.priceTier,
    priceTierLabel: row.priceTierLabel ?? null,
    priceTierActive: row.priceTierActive ?? null,
    paymentInterval: row.paymentInterval,
    customAmountSet: row.customAmount !== null,
    lastPhaseChangeAt: day(row.lastPhaseChangeAt),
    endedAt: day(row.endedAt),
    awaitingApproval: row.awaitingApproval,
    registrationKind: row.registrationKind,
    awaitingConfirmation: row.confirmTokenHash !== null,
    instanceStatus: row.instance?.status ?? null,
    instanceSubdomain: row.instance?.deletedAt ? null : (row.instance?.subdomain ?? null),
    instanceDeletedAt: day(row.instance?.deletedAt ?? null),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Hängt jedem Abo die Bezeichnung seiner Preisstufe aus der Preisliste SEINER App an (archivierte Stufen zählen mit). */
export async function withTierLabels<T extends { appId: string; priceTier: string | null }>(
  db: DbClient,
  rows: T[],
): Promise<(T & { priceTierLabel: string | null; priceTierActive: boolean | null })[]> {
  const keyed = rows.filter((r) => r.priceTier);
  const tiers =
    keyed.length === 0
      ? []
      : await db.priceTier.findMany({
          where: { OR: keyed.map((r) => ({ appId: r.appId, key: r.priceTier as string })) },
          select: { appId: true, key: true, label: true, archivedAt: true },
        });
  const byKey = new Map(tiers.map((t) => [`${t.appId}\u0000${t.key}`, t]));
  return rows.map((r) => {
    const tier = r.priceTier ? byKey.get(`${r.appId}\u0000${r.priceTier}`) : undefined;
    return {
      ...r,
      priceTierLabel: tier?.label ?? null,
      priceTierActive: r.priceTier ? tier !== undefined && tier.archivedAt === null : null,
    };
  });
}

/** Wie `withTierLabels` für ein einzelnes Abo. */
export async function withTierLabel<T extends { appId: string; priceTier: string | null }>(
  db: DbClient,
  row: T,
): Promise<T & { priceTierLabel: string | null; priceTierActive: boolean | null }> {
  return (await withTierLabels(db, [row]))[0]!;
}
