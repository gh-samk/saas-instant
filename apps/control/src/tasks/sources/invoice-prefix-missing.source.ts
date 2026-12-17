import { today } from '@saas-instant/shared';
import { BILLABLE_PHASES } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Eine App hat Abos mit Rechnungen (zahlend, pausiert, beendet), aber kein Rechnungskürzel: Für sie lässt sich keine Rechnung erzeugen (Nummernkreis
 * `<KÜRZEL>-<JJJJ>-<NNNN>`). Die Aufgabe führt in die App-Verwaltung und verschwindet mit dem Kürzel.
 */
export const invoicePrefixMissing: TaskSource = {
  kind: 'invoice_prefix_missing',

  async collect(context: TasksContext): Promise<SourceResult> {
    const where = { active: true, invoicePrefix: null, subscriptions: { some: { phase: { in: [...BILLABLE_PHASES] } } } };
    const [rows, total] = await Promise.all([
      context.prisma.app.findMany({ where, select: { id: true, slug: true, name: true }, orderBy: { name: 'asc' }, take: context.limit }),
      context.prisma.app.count({ where }),
    ]);
    const day = today();
    return {
      total,
      tasks: rows.map((app) => ({
        kind: 'invoice_prefix_missing' as const,
        dueAt: day,
        urgency: urgencyFrom(day, day),
        title: `Rechnungskürzel für ${app.name} fehlt`,
        reason:
          `${app.name} hat Abos, die Rechnungen bekommen, aber kein Rechnungskürzel. Ohne Kürzel (2 bis 6 Zeichen, z. B. „TER“) lässt sich ` +
          'für diese App keine Rechnung erzeugen. Das Kürzel wird in der App-Verwaltung eingestellt und ist nach der ersten Rechnung gesperrt.',
        action: { kind: 'app_open' as const, label: 'App öffnen', target: `/settings/apps/${app.slug}?tab=invoices` },
        appId: app.id,
        appSlug: app.slug,
      })),
    };
  },
};
