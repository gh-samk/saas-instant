import { today } from '@saas-instant/shared';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Eine App erklärt im Manifest Instanz-Vertrag 2, aber „Vertrag prüfen" ist nicht bestanden: Der Abgleich der
 * Organisationsdaten ruht, und neue Instanzen bekommen die Anbindung nicht. Die Prüfung bleibt manuell (sie braucht eine
 * laufende Probe-Instanz); die Aufgabe macht sie sichtbar verbindlich und verschwindet mit der bestandenen Prüfung.
 */
export const contractUnchecked: TaskSource = {
  kind: 'contract_unchecked',

  async collect(context: TasksContext): Promise<SourceResult> {
    const slugs = context.contractApps ?? [];
    if (slugs.length === 0) return { tasks: [], total: 0 };
    const where = { slug: { in: [...slugs] }, active: true, OR: [{ contractCheckPassed: null }, { contractCheckPassed: false }] };
    const [rows, total] = await Promise.all([
      context.prisma.app.findMany({ where, select: { id: true, slug: true, name: true }, orderBy: { name: 'asc' }, take: context.limit }),
      context.prisma.app.count({ where }),
    ]);
    const day = today();
    return {
      total,
      tasks: rows.map((app) => ({
        kind: 'contract_unchecked' as const,
        dueAt: day,
        urgency: urgencyFrom(day, day),
        title: `Vertrag von ${app.name} nicht geprüft`,
        reason:
          `${app.name} erklärt den Instanz-Vertrag 2, aber „Vertrag prüfen“ ist nicht bestanden. Bis dahin ruht der Abgleich der ` +
          'Organisationsdaten, und neue Instanzen bekommen die Anbindung nicht.',
        action: { kind: 'app_open' as const, label: 'Vertrag prüfen', target: `/settings/apps/${app.slug}?tab=contract` },
        appId: app.id,
        appSlug: app.slug,
      })),
    };
  },
};
