import { dateStringFromDate } from '@saas-instant/shared';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { SourceResult, TaskSource, TasksContext } from '../tasks.types';

/**
 * Registrierungen (Testphase oder Freigabe), deren Phase steht, die aber keine Instanz haben: die automatische
 * Anlage ist gescheitert (Anbieter, Subdomain) oder die Folgearbeit nach dem Erfassungsbogen riss ab. Die
 * Systemnotiz an der Organisation nennt den Grund; die Instanz lässt sich von Hand anlegen. Die Aufgabe
 * entscheidet nichts.
 */
export const registrationNoInstance: TaskSource = {
  kind: 'registration_no_instance',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where = { registrationKind: { not: null }, phase: { in: ['trial' as const, 'paying' as const] }, instance: null };
    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          updatedAt: true,
          app: { select: { name: true } },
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
          kind: 'registration_no_instance' as const,
          dueAt,
          urgency: urgencyFrom(dueAt, context.todayDay),
          title: `Instanz fehlt: ${row.company.name} (${row.app.name})`,
          reason:
            'Die Registrierung ist angenommen, aber die Instanz ließ sich nicht automatisch anlegen (siehe ' +
            'Notiz). Bitte von Hand anlegen und die Einladung senden.',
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
