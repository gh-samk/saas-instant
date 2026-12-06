import { dateStringFromDate, toDate } from '@saas-instant/shared';
import { derivedStatus } from '../../subscriptions/subscription.status';
import { COMPANY_REF_SELECT } from '../company-ref';
import { urgencyFrom } from '../urgency';
import type {
  TasksContext,
  TaskSource,
  SourceResult,
} from '../tasks.types';

/**
 * Testphasen, die auf „zahlend" wechseln müssten — bei denen aber keine
 * Preisvereinbarung hinterlegt ist ([H1]).
 *
 * WARUM DAS EINE AUFGABE IST UND KEIN AUTOMATISCHER WECHSEL:
 * Der Zeitplan darf `trial → zahlend` nur vollziehen, weil dieser
 * Wechsel OHNE GELDFOLGE ist — das ist die Bedingung, unter der R5 ihn
 * überhaupt erlaubt. Ohne Preisstufe und ohne abweichenden Betrag wäre
 * `paying` aber genau die Behauptung, für die es keine Grundlage gibt: In
 * Etappe 4 setzen die Rechnungen auf diesem Status auf. Der Zeitplan übergeht
 * solche Organisationen deshalb, und stattdessen entsteht hier eine Aufgabe.
 *
 * So bleibt R5 auch nach Etappe 4 eine Eigenschaft und nicht bloß eine
 * Zusicherung, die durch das Hinzufügen der Rechnungen still verfällt.
 */
export const priceInfoMissing: TaskSource = {
  kind: 'price_info_missing',

  async collect(context: TasksContext): Promise<SourceResult> {
    // Je ABO ohne abweichenden Betrag: zahlend ohne Stufe der eigenen App (eine archivierte eigene Stufe gilt weiter,
    // Bestandsschutz) oder mit abgelaufener Testphase ohne AKTIVE Stufe der eigenen App (sonst liefe es still kostenlos weiter).
    const candidates = await context.prisma.subscription.findMany({
      where: {
        customAmount: null,
        OR: [{ phase: 'paying' }, { phase: 'trial', trialEndsAt: { not: null, lte: toDate(context.todayDay) } }],
      },
      select: { id: true, phase: true, appId: true, priceTier: true },
    });
    const tiers = candidates.length === 0
      ? []
      : await context.prisma.priceTier.findMany({
          where: { appId: { in: [...new Set(candidates.map((r) => r.appId))] } },
          select: { appId: true, key: true, archivedAt: true },
        });
    const own = new Map(tiers.map((t) => [`${t.appId}\u0000${t.key}`, t.archivedAt === null]));
    const where = {
      id: {
        in: candidates
          .filter((r) => {
            const active = own.get(`${r.appId}\u0000${r.priceTier}`);
            return r.phase === 'paying' ? active === undefined : active !== true;
          })
          .map((r) => r.id),
      },
    };

    const [rows, total] = await Promise.all([
      context.prisma.subscription.findMany({
        where,
        select: {
          phase: true,
          trialEndsAt: true,
          startedAt: true,
          createdAt: true,
          app: { select: { slug: true, trialDays: true } },
          company: { select: COMPANY_REF_SELECT },
        },
        orderBy: [{ trialEndsAt: 'asc' }, { createdAt: 'asc' }],
        take: context.limit,
      }),
      context.prisma.subscription.count({ where }),
    ]);

    return {
      total,
      tasks: rows.flatMap((row) => {
        if (row.phase === 'paying') {
          const dueAt = dateStringFromDate(row.startedAt ?? row.createdAt);
          return [
            {
              kind: 'price_info_missing' as const,
              dueAt,
              urgency: 'high' as const,
              title: `Preisstufe für ${row.company.name} hinterlegen (${row.app.slug})`,
              reason: 'Das Abo ist „Zahlend", aber es gibt keine gültige Preisstufe (fehlt oder gehört zu einer anderen App) und keinen abweichenden Betrag. Es lässt sich nicht abrechnen.',
              action: { kind: 'price_agree' as const, label: 'Preis hinterlegen', target: `/companies/${row.company.id}` },
              company: { id: row.company.id, name: row.company.name, status: derivedStatus(row.company.subscriptions) },
            },
          ];
        }
        if (row.trialEndsAt === null) return [];
        const dueAt = dateStringFromDate(row.trialEndsAt);
        return [
          {
            kind: 'price_info_missing' as const,
            dueAt,
            urgency: urgencyFrom(dueAt, context.todayDay),
            title: `Preis mit ${row.company.name} vereinbaren (${row.app.slug})`,
            reason:
              `Die Testphase läuft seit mehr als ` +
              `${row.app.trialDays} Tagen, aber es ist weder eine ` +
              'Preisstufe noch ein abweichender Betrag hinterlegt. Der ' +
              'Wechsel auf „Zahlend" findet deshalb NICHT von allein statt — ' +
              'er wird vorgeschlagen, nicht vollzogen (R5).',
            action: {
              kind: 'price_agree' as const,
              label: 'Preis hinterlegen',
              target: `/companies/${row.company.id}`,
            },
            company: {
              id: row.company.id,
              name: row.company.name,
              status: derivedStatus(row.company.subscriptions),
            },
          },
        ];
      }),
    };
  },
};
