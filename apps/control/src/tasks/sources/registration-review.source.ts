import { dateStringFromDate } from '@saas-instant/shared';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { SourceResult, TaskSource, TasksContext } from '../tasks.types';

/**
 * Zahlende Buchungen, deren Erfassungsbogen da ist und die auf die Freigabe warten (`awaitingApproval`).
 * Sofort fällig: Der Kunde wartet auf die Entscheidung. Die Aufgabe entscheidet nichts — Freigabe und
 * Absage laufen über die Abo-Endpunkte hinter zweitem Faktor.
 */
export const registrationReview: TaskSource = {
  kind: 'registration_review',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where = { awaitingApproval: true, phase: 'inquiry' as const };
    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          id: true,
          appId: true,
          updatedAt: true,
          app: { select: { name: true, slug: true } },
          company: { select: { id: true, name: true, subscriptions: { select: { phase: true } } } },
        },
        orderBy: { updatedAt: 'asc' },
        take: context.limit,
      }),
      context.prisma.subscription.count({ where }),
    ]);
    return {
      total,
      tasks: rows.map((row) => {
        const dueAt = dateStringFromDate(row.updatedAt);
        return {
          kind: 'registration_review' as const,
          dueAt,
          urgency: urgencyFrom(dueAt, context.todayDay),
          subscriptionId: row.id,
          appId: row.appId,
          appSlug: row.app.slug,
          title: `Registrierung prüfen: ${row.company.name} (${row.app.name})`,
          reason:
            'Die Organisation hat ihre Adresse bestätigt, den Erfassungsbogen abgeschickt und AGB und AVV ' +
            'angenommen. Bitte die Buchung freigeben oder ablehnen.',
          action: {
            kind: 'company_open' as const,
            label: 'Organisation öffnen',
            target: `/companies/${row.company.id}`,
          },
          company: {
            id: row.company.id,
            name: row.company.name,
            status: derivedStatus(row.company.subscriptions),
          },
        };
      }),
    };
  },
};
