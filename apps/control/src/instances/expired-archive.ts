import type { Prisma } from '.prisma/control-client';
import { PURGE_DAYS, datePlusDays, toDate, today } from '@saas-instant/shared';

/** Abo der Instanz seit mindestens `PURGE_DAYS` Tagen beendet (`endedAt`); ein Neustart setzt `endedAt` zurück. */
export function endedSubscription(day: string = today()): Prisma.InstanceWhereInput {
  return { subscription: { phase: 'ended', endedAt: { not: null, lte: toDate(datePlusDays(day, -PURGE_DAYS)) } } };
}

/** Archivierte Instanzen, deren Löschfrist (`PURGE_DAYS` nach `archivedAt`) heute erreicht oder vorbei ist — gleich welche Phase das Abo hat. Schon gelöschte (`deletedAt`) sind keine Kandidaten mehr. */
export function dueArchive(day: string = today()): Prisma.InstanceWhereInput {
  return {
    status: 'archived',
    deletedAt: null,
    archivedAt: { not: null, lte: toDate(datePlusDays(day, -PURGE_DAYS)) },
  };
}

/** Gelöscht wird nur, wenn BEIDES gilt: Instanz seit 14 Tagen archiviert UND ihr Abo seit 14 Tagen archiviert (Phase `ended`). Warnung, Coolify, Plan, Bestätigung und Löschung prüfen alle dies. */
export function expiredArchive(day: string = today()): Prisma.InstanceWhereInput {
  return { ...dueArchive(day), ...endedSubscription(day) };
}

/**
 * Fällig UND Coolify-Anwendung schon gelöscht: erst dann darf der Agent den Speicher leeren
 * (Reihenfolge der Löschung). Grundlage von `purge` im Sicherungsplan und der Bestätigung.
 */
export function expiredArchiveProviderGone(day: string = today()): Prisma.InstanceWhereInput {
  return { ...expiredArchive(day), providerRef: null };
}
