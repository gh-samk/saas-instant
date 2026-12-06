import { dateStringFromDate } from '@saas-instant/shared';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { COMPANY_REF_SELECT } from '../company-ref';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Beendete Organisationen, deren Instanz noch nicht archiviert ist.
 *
 * Sie ARCHIVIERT NICHTS (R4): Archivieren sichert und stoppt die Instanz und
 * bleibt ein bewusster Klick. Die Aufgabe führt nur zur Organisation. Fällig
 * ist sie ab dem Tag des Phasenwechsels.
 */
export const instanceStillActive: TaskSource = {
  kind: 'instance_still_active',

  async collect(context: TasksContext): Promise<SourceResult> {
    // Je ABO: Eine Organisation kann ein beendetes und ein laufendes Abo haben.
    const where = {
      phase: 'ended' as const,
      instance: { is: { status: { not: 'archived' as const } } },
    };

    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          lastPhaseChangeAt: true,
          app: { select: { slug: true } },
          company: { select: COMPANY_REF_SELECT },
        },
        orderBy: { lastPhaseChangeAt: 'asc' },
        take: context.limit,
      }),
      context.prisma.subscription.count({ where }),
    ]);

    return {
      total,
      tasks: rows.map((row) => {
        const dueAt =
          row.lastPhaseChangeAt === null
            ? context.todayDay
            : dateStringFromDate(row.lastPhaseChangeAt);
        return {
          kind: 'instance_still_active' as const,
          dueAt,
          urgency: urgencyFrom(dueAt, context.todayDay),
          title: `Instanz von ${row.company.name} (${row.app.slug}) noch aktiv`,
          reason:
            'Das Abo ist beendet, seine Instanz ist aber nicht ' +
            'archiviert. Archivieren sichert und stoppt sie; das geschieht ' +
            'nur auf deinen Klick.',
          action: {
            kind: 'company_open' as const,
            label: 'Instanz archivieren',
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
