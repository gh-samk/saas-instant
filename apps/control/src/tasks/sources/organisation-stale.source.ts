import type { Prisma } from '.prisma/control-client';
import { STALE_AFTER_MS } from '../../organisation/organisation-sync.service';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Eine Instanz ist länger als 24 Stunden nicht mit den Organisationsdaten abgeglichen (Instanz-Vertrag 2): sie ist nicht
 * erreichbar, lehnt das Token ab, antwortet falsch, oder der Tresor war so lange gesperrt. Die Wiederholung läuft von selbst
 * weiter (1 Min, 10 Min, 1 Std, dann stündlich); die Aufgabe verschwindet mit dem ersten gelungenen Abgleich. Sie ändert nichts.
 */
export const organisationStale: TaskSource = {
  kind: 'organisation_stale',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where: Prisma.OrganisationSyncWhereInput = {
      pendingSince: { lt: new Date(context.now.getTime() - STALE_AFTER_MS) },
      instance: { is: { deletedAt: null, status: { in: ['active', 'paused'] } } },
    };
    const [rows, total] = await Promise.all([
      context.prisma.organisationSync.findMany({
        where,
        select: {
          lastError: true,
          instance: {
            select: {
              subdomain: true,
              subscription: {
                select: {
                  app: { select: { slug: true } },
                  company: { select: { id: true, name: true, subscriptions: { select: { phase: true } } } },
                },
              },
            },
          },
        },
        orderBy: { pendingSince: 'asc' },
        take: context.limit,
      }),
      context.prisma.organisationSync.count({ where }),
    ]);
    return {
      total,
      tasks: rows.map((row) => ({
        kind: 'organisation_stale' as const,
        dueAt: context.todayDay,
        urgency: urgencyFrom(context.todayDay, context.todayDay),
        title: `Organisationsdaten von ${row.instance.subscription.company.name} nicht abgeglichen`,
        reason:
          `Die Instanz ${row.instance.subdomain} (App ${row.instance.subscription.app.slug}) ist seit mehr als 24 Stunden nicht ` +
          `mit den Organisationsdaten abgeglichen (${row.lastError ?? 'Tresor gesperrt oder noch nicht versucht'}). Die Wiederholung läuft weiter.`,
        action: {
          kind: 'company_open' as const,
          label: 'Organisation öffnen',
          target: `/companies/${row.instance.subscription.company.id}?tab=instance`,
        },
        company: {
          id: row.instance.subscription.company.id,
          name: row.instance.subscription.company.name,
          status: derivedStatus(row.instance.subscription.company.subscriptions),
        },
      })),
    };
  },
};
