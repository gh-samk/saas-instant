import type { Prisma } from '.prisma/control-client';
import { UPDATE_STALE_MS } from '../../instances/instance.rules';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Ein Update einer Instanz ist gescheitert (Sicherung, Ausrollen oder Gesundheitsprüfung). Der Grund und der Verweis
 * auf die Sicherung vor dem Update stehen in `Instance.updateMessage`. Die Aufgabe verschwindet, sobald ein späteres
 * Update gelingt; die Automatik übergeht solche Instanzen, bis jemand es von Hand erledigt hat. Sie ändert nichts.
 */
export const updateFailed: TaskSource = {
  kind: 'update_failed',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where: Prisma.SubscriptionWhereInput = {
      instance: {
        is: {
          status: 'active',
          deletedAt: null,
          // Ein hängengebliebenes „läuft“ zählt wie ein Fehlschlag (die Anzeige zeigt es ebenso).
          OR: [{ updateState: 'failed' }, { updateState: 'running', updateStartedAt: { lt: new Date(context.now.getTime() - UPDATE_STALE_MS) } }],
        },
      },
    };
    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          app: { select: { slug: true } },
          instance: { select: { subdomain: true, updateMessage: true } },
          company: { select: { id: true, name: true, subscriptions: { select: { phase: true } } } },
        },
        orderBy: { lastPhaseChangeAt: 'asc' },
        take: context.limit,
      }),
      context.prisma.subscription.count({ where }),
    ]);

    return {
      total,
      tasks: rows.map((row) => ({
        kind: 'update_failed' as const,
        dueAt: context.todayDay,
        urgency: urgencyFrom(context.todayDay, context.todayDay),
        title: `Update von ${row.company.name} fehlgeschlagen`,
        reason:
          `Das Update der Instanz ${row.instance?.subdomain ?? ''} (App ${row.app.slug}) ist gescheitert. ` +
          (row.instance?.updateMessage ?? 'Der Grund steht im Protokoll.'),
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
      })),
    };
  },
};
