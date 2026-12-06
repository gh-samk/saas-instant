import { Injectable } from '@nestjs/common';
import type { Prisma } from '.prisma/control-client';
import type { InquirySource } from '../common/inquiry-source';
import { CompanyNotFoundError } from '../companies/company.errors';
import { toDate } from '@saas-instant/shared';
import { PrismaService } from '../prisma/prisma.service';
import { BillingRunDto } from './dto/invoice.dto';
import type { InvoiceLineDto } from './dto/invoice.dto';
import { BillingRunAlreadyDoneError, InvoiceIncompleteError } from './invoice.errors';
import type { InvoiceResponse } from './invoice.response';
import { InvoiceService } from './invoice.service';
import type { Actor } from './invoice.service';
import { PricingConfigService } from './pricing.config';

const UNIT = { monthly: 'MON', half_yearly: 'C62', yearly: 'ANN' } as const;
const MONTHS = { monthly: 1, half_yearly: 6, yearly: 12 } as const;

/** Passt der Leistungszeitraum zum Rhythmus: volle Kalendermonate (1, 6 oder 12), vom Ersten bis zum Letzten? */
export function periodFitsInterval(from: string, until: string, interval: keyof typeof MONTHS): boolean {
  const [year, month, day] = from.split('-').map(Number) as [number, number, number];
  if (day !== 1) return false;
  return new Date(Date.UTC(year, month - 1 + MONTHS[interval], 0)).toISOString().slice(0, 10) === until;
}

/** Der Entwurf des Rechnungslaufs; `omitted` nennt Abos, deren Rhythmus nicht zum Leistungszeitraum passt. */
export type BillingRunResult = InvoiceResponse & { omitted: string[] };

/**
 * Der Rechnungslauf einer Organisation: EIN Entwurf mit einem Posten je
 * zahlendem Abo. Die Nummer vergibt wie immer erst das Festschreiben — es gibt
 * genau einen Nummernkreis. Befreite Abos (`exempt`) erzeugen nie einen Posten.
 */
@Injectable()
export class BillingRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoiceService,
    private readonly prices: PricingConfigService,
  ) {}

  async run(
    companyId: string,
    dto: BillingRunDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<BillingRunResult> {
    // Ein Lauf je Organisation zur Zeit: Die Sperre hält die äußere Transaktion, bis der Entwurf
    // (eigene Transaktion in `draftCreate`) festgeschrieben ist. Eine Zeilensperre auf Company
    // ginge nicht: der Fremdschlüssel des Entwurfs würde an ihr hängen bleiben.
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'billing-run:' + companyId}))`;
        return this.runIn(tx, companyId, dto, actor, source);
      },
      { timeout: 30_000 },
    );
  }

  /** Alles in EINER Transaktion und damit einer Verbindung; liefert den Entwurf. */
  private async runIn(
    tx: Prisma.TransactionClient,
    companyId: string,
    dto: BillingRunDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<BillingRunResult> {
    if ((await tx.company.count({ where: { id: companyId } })) === 0) {
      throw new CompanyNotFoundError();
    }
    // Nicht doppelt: Entwurf oder nicht stornierte Rechnung desselben Leistungszeitraums.
    const existing = await tx.invoice.findFirst({
      where: {
        companyId,
        servicePeriodFrom: toDate(dto.servicePeriodFrom),
        servicePeriodUntil: toDate(dto.servicePeriodUntil),
        cancelledInvoiceId: null,
        cancellationInvoice: null,
      },
      select: { id: true },
    });
    if (existing) throw new BillingRunAlreadyDoneError(existing.id);
    const subs = await tx.subscription.findMany({
      where: { companyId, phase: 'paying' },
      include: { app: { select: { id: true, name: true } } },
      orderBy: { app: { slug: 'asc' } },
    });
    if (subs.length === 0) {
      throw new InvoiceIncompleteError(['Die Organisation hat kein zahlendes Abo.']);
    }

    const problems: string[] = [];
    const lines: InvoiceLineDto[] = [];
    const omitted: string[] = [];
    for (const s of subs) {
      const name = s.app.name;
      if (s.paymentInterval === null) {
        problems.push(`${name}: Es fehlt der Abrechnungsrhythmus.`);
        continue;
      }
      if (!periodFitsInterval(dto.servicePeriodFrom, dto.servicePeriodUntil, s.paymentInterval)) {
        // Ein Posten über einen Zeitraum, der nicht zum Rhythmus passt, wäre falsch abgerechnet: weglassen und melden.
        omitted.push(`${name}: Der Leistungszeitraum passt nicht zum Rhythmus (${s.paymentInterval}).`);
        continue;
      }
      const table = this.prices.read(s.appId);
      const tier = s.priceTier ? this.prices.tier(s.priceTier, s.appId) : null;
      let cent: number;
      let label = name;
      if (s.customAmount !== null) {
        cent = Math.round(Number(s.customAmount) * 100);
      } else if (tier !== null) {
        cent = {
          monthly: tier.monthlyCent,
          half_yearly: tier.halfYearlyCent,
          yearly: tier.yearlyCent,
        }[s.paymentInterval];
        label = `${name} — ${tier.label}`;
      } else {
        problems.push(`${name}: Es fehlt die Preisstufe oder ein abweichender Betrag.`);
        continue;
      }
      lines.push({
        label,
        quantity: 1,
        unit: UNIT[s.paymentInterval],
        unitPriceNetCent: cent,
        taxRate: table.taxRate,
        appId: s.appId,
        priceTierKey: tier !== null && s.customAmount === null ? tier.key : undefined,
        periodFrom: dto.servicePeriodFrom,
        periodUntil: dto.servicePeriodUntil,
      });
    }
    // Passt gar nichts, ist der Zeitraum falsch gewählt: 422 statt eines leeren Entwurfs.
    if (lines.length === 0 && omitted.length > 0) throw new InvoiceIncompleteError([...problems, ...omitted]);
    if (problems.length > 0) throw new InvoiceIncompleteError(problems);

    // Nicht doppelt je App: jede Rechnung (Entwurf oder gültig), die für dieselbe App einen sich überschneidenden
    // Zeitraum abrechnet — nicht nur der exakt gleiche.
    const from = toDate(dto.servicePeriodFrom);
    const until = toDate(dto.servicePeriodUntil);
    const overlapping = await tx.invoice.findFirst({
      where: {
        companyId,
        cancelledInvoiceId: null,
        cancellationInvoice: null,
        lines: {
          some: {
            appId: { in: lines.map((l) => l.appId as string) },
            // Nur Abo-Posten (Einheit des Rhythmus): ein Einrichtungs- oder Sonderposten zur App sperrt den Lauf nicht.
            unit: { in: Object.values(UNIT) },
            // Ohne eigenen Zeitraum (NULL) gilt ein Abo-Posten vorsichtshalber als überlappend: lieber ein Lauf zu wenig
            // als eine Doppelabrechnung.
            OR: [
              { periodFrom: null },
              { periodUntil: null },
              { periodFrom: { lte: until }, periodUntil: { gte: from } },
            ],
          },
        },
      },
      select: { id: true },
    });
    if (overlapping) throw new BillingRunAlreadyDoneError(overlapping.id);

    const draft = await this.invoices.draftCreate(
      companyId,
      {
        invoiceDate: dto.invoiceDate,
        servicePeriodFrom: dto.servicePeriodFrom,
        servicePeriodUntil: dto.servicePeriodUntil,
        lines,
      },
      actor,
      source,
      tx,
    );
    return { ...draft, omitted };
  }
}
