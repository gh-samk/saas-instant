import { Injectable } from '@nestjs/common';
import { datePlusDays, dateStringFromDate, today, toDate } from '@saas-instant/shared';
import { CompanyNotFoundError } from '../companies/company.errors';
import {
  SubscriptionAmbiguousError,
  SubscriptionNotFoundError,
} from '../subscriptions/subscription.errors';
import { PrismaService } from '../prisma/prisma.service';
import { PricingConfigService } from './pricing.config';
import { averageActivePersons, tierFor } from './pricing.tier';
import type { PriceSuggestion, SuggestionBlocker } from './pricing.types';

/**
 * Beginn der Bezeichnung eines Einrichtungspostens (`Einrichtung — {Stufe}`,
 * siehe `invoicePriceSuggestion.label3`). Der Posten trägt kein eigenes
 * Kennzeichen; die Bezeichnung ist die einzige Spur, an der sich ein bereits
 * berechnetes Einrichtungshonorar erkennen lässt.
 */
export const SETUP_LABEL_PREFIX = 'Einrichtung';

/**
 * Der Stufenvorschlag — R5 in Reinform: er wird ANGEZEIGT, nicht vollzogen.
 *
 * Es gibt in diesem Dienst keinen Schreibvorgang. `Organisation.preisstufe`
 * setzt ausschließlich die Betreiberin von Hand über den bestehenden
 * `OrganisationController`. Diese Trennung ist der Grund, warum die
 * Aufgabenquelle `preisangabe_fehlt` aus Etappe 2 auch nach Etappe 4 noch
 * trägt: Sie meldet Piloten ohne Preisvereinbarung, und Etappe 4 hat nichts
 * hinzugefügt, was diese Vereinbarung von selbst herstellte.
 */
@Injectable()
export class PricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly priceConfig: PricingConfigService,
  ) {}

  /**
   * Vorschlag für eine Organisation, gerechnet auf den DURCHSCHNITT der
   * aktiven Personen über die letzten 90 Tage vor dem Stichtag.
   *
   * Der Auftrag nennt den Grund für den Durchschnitt statt eines Stichwerts
   * selbst: „damit niemand wegen einer einzelnen Woche über die Schwelle
   * kippt". Die Zeitreihe kommt aus `Kennzahl` (Etappe 3).
   *
   * `stichtag` ist ausdrücklich ein Parameter und nicht `heute()`: Eine
   * Rechnung wird gelegentlich rückwirkend geschrieben, und dann muss die
   * Grundlage der Zeitraum VOR dem Rechnungsdatum sein, nicht vor dem Tag des
   * Tippens.
   */
  async suggestion(
    companyId: string,
    cutoffDate: string = today(),
    appSlug?: string,
  ): Promise<PriceSuggestion> {
    const exists = await this.prisma.company.count({ where: { id: companyId } });
    if (exists === 0) throw new CompanyNotFoundError();
    // Der Vorschlag gilt für EIN Abo: die genannte App, sonst das einzige.
    const subs = await this.prisma.subscription.findMany({
      where: { companyId, ...(appSlug ? { app: { slug: appSlug } } : {}) },
      select: {
        appId: true,
        customAmount: true,
        priceTier: true,
        paymentInterval: true,
        trialEndsAt: true,
        instance: { select: { id: true } },
      },
      take: 2,
    });
    if (subs.length === 0) throw new SubscriptionNotFoundError();
    if (subs.length > 1) throw new SubscriptionAmbiguousError();
    const company = subs[0]!;
    const table = this.priceConfig.read(company.appId);

    // [N8f] Die Einrichtung wird EINMAL berechnet. Steht sie schon auf einer
    // festgeschriebenen, nicht stornierten Rechnung der Organisation, wird sie
    // nicht noch einmal vorgeschlagen — sonst läge der Posten auf jeder
    // folgenden Rechnung wieder als Vorschlag da. Eine stornierte Rechnung
    // zählt nicht (der Storno nimmt die Leistung zurück), ebenso wenig die
    // Stornorechnung selbst.
    const setupInvoiced =
      (await this.prisma.invoiceLine.count({
        where: {
          label: { startsWith: SETUP_LABEL_PREFIX, mode: 'insensitive' },
          OR: [{ appId: company.appId }, { appId: null }],
          invoice: {
            companyId,
            finalizedAt: { not: null },
            status: { not: 'cancelled' },
            cancelledInvoiceId: null,
          },
        },
      })) > 0;

    // Der Zeitraum endet AM Stichtag und umfasst `averageDays` Tage.
    const from = datePlusDays(cutoffDate, -(table.averageDays - 1));
    const period = { from, until: cutoffDate };

    const blockers: SuggestionBlocker[] = [];
    let measurements: (number | null)[] = [];

    if (company.instance === null) {
      blockers.push('no_instance');
    } else {
      const rows = await this.prisma.metric.findMany({
        where: {
          instanceId: company.instance.id,
          date: { gte: toDate(from), lte: toDate(cutoffDate) },
          // Gescheiterte Abfragen haben keine Zahlen und dürfen den
          // Durchschnitt nicht nach unten ziehen (siehe `pricing.tier.ts`).
          fetchSuccessful: true,
        },
        select: { activePersons: true },
      });
      measurements = rows.map((z) => z.activePersons);
    }

    const { average, measurementDays } = averageActivePersons(measurements);
    if (average === null && company.instance !== null) {
      blockers.push('no_metrics');
    }

    const subscriptionCalculableFrom =
      company.trialEndsAt === null
        ? null
        : dateStringFromDate(company.trialEndsAt);
    // Die Einrichtung ist mit dem Aufsetzen der Instanz erbracht und sofort
    // berechenbar. Das Abo beginnt erst nach der Testphase.
    const subscriptionCalculable =
      subscriptionCalculableFrom !== null && cutoffDate >= subscriptionCalculableFrom;
    if (subscriptionCalculableFrom !== null && !subscriptionCalculable) {
      blockers.push('instance_too_young');
    }

    return {
      tier: average === null ? null : tierFor(average, table.tiers),
      blockers,
      averageActivePersons:
        average === null ? null : Math.round(average * 10) / 10,
      measurementDays,
      period,
      // Als ZEICHENKETTE, wie überall in diesem Projekt: ein Decimal(10,2)
      // durch `number` zu schicken hieße Geldbeträge über Gleitkomma reichen.
      customAmount: company.customAmount?.toFixed(2) ?? null,
      subscriptionCalculableFrom,
      subscriptionCalculable,
      setupCalculable: !setupInvoiced,
      setupInvoiced,
      // Nur gelesen, nie gesetzt (R5): Der Vertrag steht, wie die Betreiberin
      // ihn eingetragen hat. `tier()` kennt auch archivierte Stufen — ein
      // Vertrag darf eine ältere Stufe weiterführen.
      contract: {
        tierKey: company.priceTier,
        tier: this.priceConfig.tier(company.priceTier, company.appId),
        appId: company.appId,
        paymentInterval: company.paymentInterval,
      },
    };
  }
}
