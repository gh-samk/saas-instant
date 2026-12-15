import { createHash } from 'node:crypto';
import type { PrismaService } from '../../prisma/prisma.service';
import { PRICE_PRESETS } from '../../invoices/pricing.config';
import type { TasksContext } from '../tasks.types';
import {
  clearDocumentTamperedCache,
  documentTampered,
} from './document-tampered.source';

/**
 * Die Quelle „Beleg manipuliert" gegen eine Datenbank-Attrappe. Die echte
 * SQL-Berechnung der Pruefsummen prueft `gobd.integration.spec.ts`.
 */


/** Dokumentzeile, die der Pruefung den gewuenschten Status liefert (Inhalt und Pruefsumme). */
function documentRow(
  row: { id: string; invoiceNumber: string | null; pdf: string; xml: string; xrechnung: string },
) {
  const content = Buffer.from('inhalt');
  const good = createHash('sha256').update(content).digest('hex');
  const part = (status: string) =>
    status === 'absent'
      ? { content: null, hash: null }
      : status === 'mismatch'
        ? { content, hash: 'f'.repeat(64) }
        : { content, hash: good };
  const [pdf, xml, xr] = [part(row.pdf), part(row.xml), part(row.xrechnung)];
  return {
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    pdfContent: pdf.content,
    pdfSha256: pdf.hash,
    xmlContent: xml.content,
    xmlSha256: xml.hash,
    xrechnungContent: xr.content,
    xrechnungSha256: xr.hash,
  };
}

const COMPANY = { id: 'c1', name: 'Muster GmbH', subscriptions: [{ phase: 'paying' }] };

function setup(findingRows: unknown[], numbers: string[]) {
  // Zaehlt nur die Abrufe der Dokumentpruefung (Befundabfrage), nicht die Nummernabfrage.
  const queryRaw = jest.fn();
  const invoiceFindMany = jest.fn(
    async (args: { where: Record<string, unknown>; select: Record<string, unknown>; cursor?: unknown }) => {
      if ('finalizedAt' in args.where) {
        if (!args.cursor) queryRaw();
        return args.cursor
          ? []
          : (findingRows as Parameters<typeof documentRow>[0][]).map(documentRow);
      }
      return 'invoiceNumber' in args.where
        ? numbers.map((invoiceNumber) => ({ invoiceNumber }))
        : [{ id: 'inv-1', company: COMPANY }];
    },
  );
  const prisma = {
    invoice: { findMany: invoiceFindMany },
  } as unknown as PrismaService;
  const context: TasksContext = {
    prisma,
    todayDay: '2026-09-01',
    now: new Date('2026-09-01T08:00:00Z'),
    since: '2026-08-25',
    limit: 25,
    priceTables: new Map([['app-1', PRICE_PRESETS]]),
    outbox: [],
  };
  return { context, prisma, queryRaw };
}

describe('Aufgabenquelle document_tampered', () => {
  it('liefert nichts bei sauberem Bestand (kein gruener Haken)', async () => {
    const { context } = setup([], ['TER-2026-0001', 'TER-2026-0002']);
    expect(await documentTampered.collect(context)).toEqual({ tasks: [], total: 0 });
  });

  it('meldet einen Beleg mit abweichender Pruefsumme, dringend, mit Organisation', async () => {
    const { context } = setup(
      [{ id: 'inv-1', invoiceNumber: 'TER-2026-0001', pdf: 'mismatch', xml: 'ok', xrechnung: 'absent', total: 1 }],
      ['TER-2026-0001'],
    );
    const result = await documentTampered.collect(context);
    expect(result.total).toBe(1);
    const task = result.tasks[0];
    expect(task).toMatchObject({
      kind: 'document_tampered',
      urgency: 'high',
      dueAt: '2026-09-01',
      title: 'Beleg manipuliert',
      company: { id: 'c1', name: 'Muster GmbH', status: 'paying' },
      action: { kind: 'company_open', target: '/companies/c1' },
    });
    expect(task?.reason).toContain('TER-2026-0001');
    expect(task?.reason).toContain('PDF: Prüfsumme stimmt nicht');
    // Kein Inhalt, keine Hashes in der Aufgabe.
    expect(task?.reason).not.toMatch(/[0-9a-f]{64}/);
  });

  it('meldet eine Luecke im Nummernkreis', async () => {
    const { context } = setup([], ['TER-2026-0001', 'TER-2026-0004']);
    const result = await documentTampered.collect(context);
    expect(result.total).toBe(1);
    expect(result.tasks[0]?.title).toBe('Lücke im Rechnungsnummernkreis');
    expect(result.tasks[0]?.reason).toContain('TER-2026-0002, TER-2026-0003');
  });

  it('haelt das Ergebnis kurz vor und rechnet danach neu', async () => {
    const { context, queryRaw } = setup([], ['TER-2026-0001']);
    await documentTampered.collect(context);
    await documentTampered.collect(context);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    await documentTampered.collect({ ...context, now: new Date('2026-09-01T08:06:00Z') });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    clearDocumentTamperedCache(context.prisma);
    await documentTampered.collect(context);
    expect(queryRaw).toHaveBeenCalledTimes(3);
  });
});
