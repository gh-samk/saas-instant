import type { Prisma } from '.prisma/control-client';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Abo und Instanz widersprechen sich: das Abo ist `paused`, die Instanz läuft noch, oder das Abo läuft wieder
 * (nicht `paused`, nicht `ended`), die Instanz steht noch. Das Stoppen oder Starten beim Anbieter ist misslungen;
 * der Grund steht im Audit-Log (`instance.pause.failure`), die nächste Nacht versucht es erneut. Die Aufgabe ändert nichts.
 */
export const pauseFailed: TaskSource = {
  kind: 'pause_failed',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where: Prisma.SubscriptionWhereInput = {
      OR: [
        { phase: 'paused', instance: { is: { status: 'active', deletedAt: null } } },
        { phase: { notIn: ['paused', 'ended'] }, instance: { is: { status: 'paused', deletedAt: null } } },
      ],
    };
    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          phase: true,
          app: { select: { slug: true } },
          instance: { select: { subdomain: true } },
          company: { select: { id: true, name: true, subscriptions: { select: { phase: true } } } },
        },
        orderBy: { lastPhaseChangeAt: 'asc' },
        take: context.limit,
      }),
      context.prisma.subscription.count({ where }),
    ]);

    return {
      total,
      tasks: rows.map((row) => {
        const pausing = row.phase === 'paused';
        return {
          kind: 'pause_failed' as const,
          dueAt: context.todayDay,
          urgency: urgencyFrom(context.todayDay, context.todayDay),
          title: `${pausing ? 'Pausieren' : 'Wiederaufnahme'} von ${row.company.name} fehlgeschlagen`,
          reason:
            `Das Abo (App ${row.app.slug}) ist ${pausing ? 'pausiert' : 'wieder aktiv'}, die Instanz ${row.instance?.subdomain ?? ''} ` +
            `${pausing ? 'läuft aber noch' : 'steht aber noch'}. Prüfe das Anbieter-Token und die Erreichbarkeit; ` +
            'der Grund steht im Protokoll. Die Verwaltung versucht es nachts erneut.',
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
