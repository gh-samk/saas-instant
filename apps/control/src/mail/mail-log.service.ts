import { Injectable } from '@nestjs/common';
import type { DeliveryStatus, Prisma } from '.prisma/control-client';
import { maskLinksIn } from '../common/log-masking';
import { PrismaService } from '../prisma/prisma.service';
import { MailNotFoundError } from './mail-log.errors';

/** Statusgruppen des Protokolls: gesendet, wartet (in der Schlange oder im Versand), fehlgeschlagen. */
export type MailLogStatus = 'sent' | 'pending' | 'failed';

const STATUS_FILTER: Record<MailLogStatus, DeliveryStatus[]> = {
  sent: ['sent'],
  pending: ['queued', 'sending'],
  failed: ['failed', 'rejected'],
};

function groupOf(status: DeliveryStatus): MailLogStatus {
  return status === 'sent' ? 'sent' : status === 'failed' || status === 'rejected' ? 'failed' : 'pending';
}

export interface MailLogEntry {
  id: string;
  createdAt: string;
  sentAt: string | null;
  recipient: string;
  subject: string;
  status: MailLogStatus;
  /** Fehlerklasse des letzten Versuchs (`verbindung`, `tls` …), nie der Wortlaut des Relays. */
  errorClass: string | null;
  errorCount: number;
  company: { id: string; name: string } | null;
  app: { id: string; slug: string; name: string } | null;
}

export interface MailLogDetail extends MailLogEntry {
  /** Wortlaut zum Versandzeitpunkt; Links sind maskiert (Token im Pfad und in `token`/`code`). */
  text: string;
}

export interface MailLogFilter {
  status?: MailLogStatus;
  appId?: string;
  companyId?: string;
  page?: number;
  perPage?: number;
}

const PER_PAGE_DEFAULT = 25;

const SELECT = {
  id: true,
  createdAt: true,
  sentAt: true,
  recipientAddress: true,
  subject: true,
  deliveryStatus: true,
  lastErrorClass: true,
  errorCount: true,
  appId: true,
  company: { select: { id: true, name: true } },
} as const;

/**
 * Das Mail-Protokoll: lesende Sicht auf die Systemmails in `MailDelivery` (Transaktionskanal; Rundmails haben ihren
 * eigenen Bereich). Nur lesen — an den Nachweisen ändert dieser Dienst nichts.
 */
@Injectable()
export class MailLogService {
  constructor(private readonly prisma: PrismaService) {}

  async list(filter: MailLogFilter): Promise<{ entries: MailLogEntry[]; total: number; page: number; perPage: number }> {
    const page = filter.page ?? 1;
    const perPage = filter.perPage ?? PER_PAGE_DEFAULT;
    const where: Prisma.MailDeliveryWhereInput = {
      channel: 'transactional',
      ...(filter.status !== undefined ? { deliveryStatus: { in: STATUS_FILTER[filter.status] } } : {}),
      ...(filter.appId !== undefined ? { appId: filter.appId } : {}),
      ...(filter.companyId !== undefined ? { companyId: filter.companyId } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.mailDelivery.findMany({
        where,
        select: SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      this.prisma.mailDelivery.count({ where }),
    ]);
    const apps = await this.appsOf(rows.map((row) => row.appId));
    return { entries: rows.map((row) => this.entry(row, apps)), total, page, perPage };
  }

  async detail(id: string): Promise<MailLogDetail> {
    const row = await this.prisma.mailDelivery.findFirst({
      where: { id, channel: 'transactional' },
      select: { ...SELECT, contentSnapshot: true },
    });
    if (row === null) throw new MailNotFoundError();
    const apps = await this.appsOf([row.appId]);
    return { ...this.entry(row, apps), text: maskLinksIn(row.contentSnapshot) };
  }

  private async appsOf(ids: (string | null)[]): Promise<Map<string, { id: string; slug: string; name: string }>> {
    const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
    if (wanted.length === 0) return new Map();
    const rows = await this.prisma.app.findMany({ where: { id: { in: wanted } }, select: { id: true, slug: true, name: true } });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private entry(
    row: {
      id: string;
      createdAt: Date;
      sentAt: Date | null;
      recipientAddress: string;
      subject: string;
      deliveryStatus: DeliveryStatus;
      lastErrorClass: string | null;
      errorCount: number;
      appId: string | null;
      company: { id: string; name: string } | null;
    },
    apps: Map<string, { id: string; slug: string; name: string }>,
  ): MailLogEntry {
    return {
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      sentAt: row.sentAt?.toISOString() ?? null,
      recipient: row.recipientAddress,
      subject: row.subject,
      status: groupOf(row.deliveryStatus),
      errorClass: row.lastErrorClass,
      errorCount: row.errorCount,
      company: row.company,
      app: row.appId === null ? null : (apps.get(row.appId) ?? null),
    };
  }
}
