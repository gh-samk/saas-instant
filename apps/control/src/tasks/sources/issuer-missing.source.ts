import { today } from '@saas-instant/shared';
import { BILLABLE_PHASES } from '../../subscriptions/subscription.status';
import { urgencyFrom } from '../urgency';
import type { TasksContext, TaskSource, SourceResult } from '../tasks.types';

/**
 * Das Aussteller-Profil (Einstellungen → Firmendaten) fehlt oder ist unvollständig, obwohl es Abos mit Rechnungen gibt (zahlend, pausiert, beendet): Rechnungen
 * und Zahlungserinnerungen werden dann weder festgeschrieben noch versendet. Der Befund kommt aus dem Kontext
 * (`issuerProblem`, gerechnet vom `TasksService`); die Aufgabe verschwindet mit dem vollständigen Profil.
 */
export const issuerMissing: TaskSource = {
  kind: 'issuer_missing',

  async collect(context: TasksContext): Promise<SourceResult> {
    if (!context.issuerProblem) return { tasks: [], total: 0 };
    if ((await context.prisma.subscription.count({ where: { phase: { in: [...BILLABLE_PHASES] } } })) === 0) return { tasks: [], total: 0 };
    const day = today();
    return {
      total: 1,
      tasks: [
        {
          kind: 'issuer_missing' as const,
          dueAt: day,
          urgency: urgencyFrom(day, day),
          title: 'Aussteller-Profil für Rechnungen fehlt',
          reason:
            `${context.issuerProblem} Solange das so ist, wird keine Rechnung festgeschrieben und keine Rechnung oder ` +
            'Zahlungserinnerung versendet.',
          action: { kind: 'settings_open' as const, label: 'Firmendaten öffnen', target: '/settings?tab=company' },
        },
      ],
    };
  },
};
