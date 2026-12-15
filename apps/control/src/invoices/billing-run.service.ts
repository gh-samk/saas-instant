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

/**
 * Die Entwürfe des Rechnungslaufs, einer je Abo; `omitted` nennt Abos ohne Entwurf (Rhythmus passt nicht zum
 * Leistungszeitraum, oder der Zeitraum ist schon berechnet).
 */
export interface BillingRunResult {
  drafts: InvoiceResponse[];
  omitted: string[];
}

/**
 * Der Rechnungslauf einer Organisation: EIN Entwurf je zahlendem Abo (eine Rechnung gehört zu genau einem Abo). Die
 * Nummer vergibt wie immer erst das Festschreiben, im Nummernkreis der App. Befreite Abos (`exempt`) erzeugen nie einen
 * Entwurf.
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
    const subs = await tx.subscription.findMany({
      where: { companyId, phase: 'paying' },
      include: { app: { select: { id: true, name: true } } },
      orderBy: { app: { slug: 'asc' } },
    });
    if (subs.length === 0) {
      throw new InvoiceIncompleteError(['Die Organisation hat kein zahlendes Abo.']);
    }

    const problems: string[] = [];
    const items: { subscriptionId: string; name: string; line: InvoiceLineDto }[] = [];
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
      items.push({ subscriptionId: s.id, name, line: {
        label,
        quantity: 1,
        unit: UNIT[s.paymentInterval],
        unitPriceNetCent: cent,
        taxRate: table.taxRate,
        appId: s.appId,
        priceTierKey: tier !== null && s.customAmount === null ? tier.key : undefined,
        periodFrom: dto.servicePeriodFrom,
        periodUntil: dto.servicePeriodUntil,
      } });
    }
    // Passt gar nichts, ist der Zeitraum falsch gewählt: 422 statt eines leeren Entwurfs.
    if (items.length === 0 && omitted.length > 0) throw new InvoiceIncompleteError([...problems, ...omitted]);
    if (problems.length > 0) throw new InvoiceIncompleteError(problems);

    // Nicht doppelt je Abo: jede Rechnung (Entwurf oder gültig) desselben Abos, die denselben Zeitraum oder mit einem
    // Abo-Posten einen sich überschneidenden Zeitraum abrechnet.
    const from = toDate(dto.servicePeriodFrom);
    const until = toDate(dto.servicePeriodUntil);
    const already: string[] = [];
    const todo: typeof items = [];
    for (const item of items) {
      const existing = await tx.invoice.findFirst({
        where: {
          subscriptionId: item.subscriptionId,
          cancelledInvoiceId: null,
          cancellationInvoice: null,
          OR: [
            { servicePeriodFrom: from, servicePeriodUntil: until },
            {
              lines: {
                some: {
                  // Nur Abo-Posten (Einheit des Rhythmus): ein Einrichtungs- oder Sonderposten sperrt den Lauf nicht.
                  unit: { in: Object.values(UNIT) },
                  // Ohne eigenen Zeitraum (NULL) gilt ein Abo-Posten vorsichtshalber als überlappend: lieber ein Lauf
                  // zu wenig als eine Doppelabrechnung.
                  OR: [
                    { periodFrom: null },
                    { periodUntil: null },
                    { periodFrom: { lte: until }, periodUntil: { gte: from } },
                  ],
                },
              },
            },
          ],
        },
        select: { id: true },
      });
      if (existing) {
        already.push(existing.id);
        omitted.push(`${item.name}: Für den Zeitraum gibt es schon eine Rechnung.`);
      } else {
        todo.push(item);
      }
    }
    if (todo.length === 0) throw new BillingRunAlreadyDoneError(already[0] as string);

    const drafts: InvoiceResponse[] = [];
    for (const item of todo) {
      drafts.push(
        await this.invoices.draftCreate(
          item.subscriptionId,
          {
            invoiceDate: dto.invoiceDate,
            servicePeriodFrom: dto.servicePeriodFrom,
            servicePeriodUntil: dto.servicePeriodUntil,
            lines: [item.line],
          },
          actor,
          source,
          tx,
        ),
      );
    }
    return { drafts, omitted };
  }
}
