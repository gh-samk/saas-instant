import { dateStringFromDate } from '@saas-instant/shared';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { SourceResult, TaskSource, TasksContext } from '../tasks.types';

/**
 * Registrierungen, deren Bestätigungslink abgelaufen ist, ohne dass der Kunde ihn benutzt hat. Das Abo steht
 * seit dem Ablauf auf „wartet auf Bestätigung"; die Aufgabe lädt ein, nachzufassen oder die Bestätigung neu
 * auszulösen (`POST /api/subscriptions/:id/confirmation-request`). Sie löst nichts aus.
 */
export const confirmationPending: TaskSource = {
  kind: 'confirmation_pending',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where = { confirmTokenHash: { not: null }, confirmedAt: null, confirmTokenExpiresAt: { lt: context.now } };
    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          confirmTokenExpiresAt: true,
          app: { select: { name: true } },
          company: { select: { id: true, name: true, subscriptions: { select: { phase: true } } } },
        },
        orderBy: { confirmTokenExpiresAt: 'asc' },
        take: context.limit,
      }),
      context.prisma.subscription.count({ where }),
    ]);
    return {
      total,
      tasks: rows.map((row) => {
        const dueAt = dateStringFromDate(row.confirmTokenExpiresAt as Date);
        return {
          kind: 'confirmation_pending' as const,
          dueAt,
          urgency: urgencyFrom(dueAt, context.todayDay),
          title: `Bestätigung ausstehend: ${row.company.name} (${row.app.name})`,
          reason:
            'Der Bestätigungslink ist abgelaufen, ohne dass die Adresse bestätigt wurde. Bitte nachfassen ' +
            'oder die Bestätigungsmail erneut auslösen.',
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
