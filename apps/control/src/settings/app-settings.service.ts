import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SubscriptionPhase } from '.prisma/control-client';
import type { DbClient } from '../prisma/db-client';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { SessionUser } from '../auth/session.service';
import { baseUrl } from '../common/base-url';
import type { InquirySource } from '../common/inquiry-source';
import { ManifestService } from '../manifest/manifest.service';
import { PrismaService } from '../prisma/prisma.service';
import { KEY_HEADER } from '../public/key';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { InvoicePrefixLockedError, InvoicePrefixTakenError } from '../invoices/invoice.errors';
import type { AppSettingsUpdateDto } from './dto/app-settings.dto';
import type { ContractCheckItem } from '../organisation/contract-check.service';

export interface AppSettingsResponse {
  /** Kennung der App (z. B. als `appId`-Filter im Mail-Protokoll). */
  id: string;
  slug: string;
  name: string;
  demoEnabled: boolean;
  trialDays: number;
  /** Instanzen nachts automatisch aktualisieren (Vorgabe aus; wirkt nur mit `CONTROL_AUTO_UPDATE_ENABLED=ja`). */
  autoUpdate: boolean;
  /** Höchste freigegebene Version (Git-Tag); `null`, solange keine ermittelt ist. */
  latestVersion: string | null;
  latestVersionCheckedAt: string | null;
  /** Aktive Instanzen dieser App, die nicht auf `latestVersion` laufen. */
  outdatedInstances: number;
  /** Kürzel des Rechnungsnummernkreises (`TER-2026-0001`); `null`: für diese App entsteht keine Rechnung. */
  invoicePrefix: string | null;
  /** Es gibt schon eine Rechnung mit dem Kürzel: Es lässt sich nicht mehr ändern. */
  invoicePrefixLocked: boolean;
  /** Adresse des App-Icons (`GET`, mit Sitzung); `null`, solange die App kein Icon im Manifest hat. */
  iconUrl: string | null;
  /** Abos dieser App ohne `ended`, insgesamt und je Phase (nur Phasen mit mindestens einem Abo). */
  subscriptionCount: number;
  /** Nicht archivierte Preisstufen dieser App. */
  priceTierCount: number;
  subscriptionsByPhase: Partial<Record<SubscriptionPhase, number>>;
  /**
   * Instanz-Vertrag: `version` aus dem Manifest (`provisioning.contract`). Bei 2 gleicht die Verwaltung die Organisationsdaten
   * erst nach bestandener Prüfung ab; `passed` ist `null`, solange nie geprüft wurde.
   */
  contract: {
    version: 1 | 2;
    passed: boolean | null;
    checkedAt: string | null;
    checks: ContractCheckItem[];
  };
  /** Zugangsweg „Webseite": der öffentliche Anfrageweg dieser App. Nie der Schlüssel selbst. */
  inquiry: {
    method: 'POST';
    /** Pfad auf der Verwaltung, z. B. `/api/public/apps/<slug>/inquiry`. */
    path: string;
    /** Vollständige Adresse (Basisadresse der Verwaltung plus Pfad). */
    url: string;
    /** Name des Headers, in dem der Proxy der Webseite den Schlüssel mitschickt. */
    keyHeader: string;
    /** Ist ein Schlüssel eingerichtet? Ohne ihn antwortet der Weg wie bei einem falschen Schlüssel. */
    keySet: boolean;
    keyRotatedAt: string | null;
  };
}

const SELECT = {
  id: true,
  slug: true,
  name: true,
  demoEnabled: true,
  trialDays: true,
  autoUpdate: true,
  latestVersion: true,
  latestVersionCheckedAt: true,
  invoicePrefix: true,
  inquiryKeyHash: true,
  inquiryKeyRotatedAt: true,
  contractCheckPassed: true,
  contractCheckedAt: true,
  contractCheckResult: true,
  _count: { select: { priceTiers: { where: { archivedAt: null } }, invoiceCounters: true } },
} as const;

/**
 * Einstellungen je App (Demo, Dauer der Testphase). Die Dauer gilt für NEUE
 * Testphasen; laufende behalten ihr `trialEndsAt`. Änderung und Audit-Eintrag
 * stehen in einer Transaktion.
 */
@Injectable()
export class AppSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    /** Liefert das Icon der App; ohne ihn (Prüfläufe) gibt es keine Icons. */
    @Optional() private readonly manifest?: ManifestService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** Abos je App und Phase, ohne `ended`. */
  private async phaseCounts(db: DbClient, appId?: string): Promise<Map<string, Partial<Record<SubscriptionPhase, number>>>> {
    const groups = await db.subscription.groupBy({
      by: ['appId', 'phase'],
      where: { phase: { not: 'ended' }, ...(appId !== undefined ? { appId } : {}) },
      _count: { _all: true },
    });
    const byApp = new Map<string, Partial<Record<SubscriptionPhase, number>>>();
    for (const group of groups) byApp.set(group.appId, { ...byApp.get(group.appId), [group.phase]: group._count._all });
    return byApp;
  }

  private shown(
    row: {
    id: string;
    slug: string;
    name: string;
    demoEnabled: boolean;
    trialDays: number;
    autoUpdate: boolean;
    latestVersion: string | null;
    latestVersionCheckedAt: Date | null;
    invoicePrefix: string | null;
    inquiryKeyHash: string | null;
    inquiryKeyRotatedAt: Date | null;
    contractCheckPassed: boolean | null;
    contractCheckedAt: Date | null;
    contractCheckResult: unknown;
    _count: { priceTiers: number; invoiceCounters: number };
  },
    byPhase: Partial<Record<SubscriptionPhase, number>> = {},
    outdatedInstances = 0,
  ): AppSettingsResponse {
    const path = `/api/public/apps/${encodeURIComponent(row.slug)}/inquiry`;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      demoEnabled: row.demoEnabled,
      trialDays: row.trialDays,
      autoUpdate: row.autoUpdate,
      latestVersion: row.latestVersion,
      latestVersionCheckedAt: row.latestVersionCheckedAt?.toISOString() ?? null,
      outdatedInstances,
      invoicePrefix: row.invoicePrefix,
      invoicePrefixLocked: row._count.invoiceCounters > 0,
      iconUrl: this.manifest?.iconUrl(row.slug) ?? null,
      priceTierCount: row._count.priceTiers,
      subscriptionCount: Object.values(byPhase).reduce((sum, n) => sum + (n ?? 0), 0),
      subscriptionsByPhase: byPhase,
      contract: {
        version: this.manifest?.app(row.slug)?.provisioning.contract ?? 1,
        passed: row.contractCheckPassed,
        checkedAt: row.contractCheckedAt?.toISOString() ?? null,
        checks: Array.isArray(row.contractCheckResult) ? (row.contractCheckResult as ContractCheckItem[]) : [],
      },
      inquiry: {
        method: 'POST',
        path,
        url: `${this.config ? baseUrl(this.config) : ''}${path}`,
        keyHeader: KEY_HEADER,
        keySet: row.inquiryKeyHash !== null,
        keyRotatedAt: row.inquiryKeyRotatedAt?.toISOString() ?? null,
      },
    };
  }

  /** Aktive Instanzen je App, die nicht auf der neuesten Version laufen (`deployedVersion = null` zählt als veraltet). */
  private async outdated(db: DbClient, apps: { id: string; latestVersion: string | null }[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const app of apps) {
      if (app.latestVersion === null) continue;
      counts.set(
        app.id,
        await db.instance.count({
          where: {
            status: 'active',
            deletedAt: null,
            subscription: { appId: app.id },
            OR: [{ deployedVersion: null }, { deployedVersion: { not: app.latestVersion } }],
          },
        }),
      );
    }
    return counts;
  }

  async list(): Promise<AppSettingsResponse[]> {
    const rows = await this.prisma.app.findMany({
      where: { active: true },
      orderBy: { slug: 'asc' },
      select: SELECT,
    });
    const counts = await this.phaseCounts(this.prisma);
    const outdated = await this.outdated(this.prisma, rows);
    return rows.map((row) => this.shown(row, counts.get(row.id), outdated.get(row.id)));
  }

  async update(
    slug: string,
    dto: AppSettingsUpdateDto,
    user: Pick<SessionUser, 'id' | 'username'>,
    source: InquirySource,
  ): Promise<AppSettingsResponse> {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.app.findFirst({ where: { slug, active: true }, select: SELECT });
      if (before === null) throw new AppNotFoundError(slug);
      if (dto.invoicePrefix !== undefined && dto.invoicePrefix !== before.invoicePrefix) {
        // Sperre auf der App-Zeile, dann prüfen: Eine Festschreibung liest das Kürzel mit FOR SHARE und wartet hier.
        await tx.$queryRaw`SELECT "id" FROM "App" WHERE "id" = ${before.id} FOR UPDATE`;
        if ((await tx.invoiceCounter.count({ where: { appId: before.id } })) > 0) throw new InvoicePrefixLockedError();
        if ((await tx.app.count({ where: { invoicePrefix: dto.invoicePrefix, NOT: { id: before.id } } })) > 0) {
          throw new InvoicePrefixTakenError();
        }
      }
      const data = {
        ...(dto.invoicePrefix !== undefined && dto.invoicePrefix !== before.invoicePrefix
          ? { invoicePrefix: dto.invoicePrefix }
          : {}),
        ...(dto.demoEnabled !== undefined && dto.demoEnabled !== before.demoEnabled
          ? { demoEnabled: dto.demoEnabled }
          : {}),
        ...(dto.trialDays !== undefined && dto.trialDays !== before.trialDays
          ? { trialDays: dto.trialDays }
          : {}),
        ...(dto.autoUpdate !== undefined && dto.autoUpdate !== before.autoUpdate
          ? { autoUpdate: dto.autoUpdate }
          : {}),
      };
      const byPhase = (await this.phaseCounts(tx, before.id)).get(before.id);
      const outdated = (await this.outdated(tx, [before])).get(before.id);
      if (Object.keys(data).length === 0) return this.shown(before, byPhase, outdated);
      const after = await tx.app.update({ where: { id: before.id }, data, select: SELECT });
      const changed = Object.keys(data) as (keyof typeof data)[];
      await this.audit.log(
        {
          userId: user.id,
          actor: user.username,
          action: AUDIT_ACTION.appSettingsUpdated,
          objectType: 'App',
          objectId: before.id,
          beforeValue: { app: slug, ...Object.fromEntries(changed.map((k) => [k, before[k]])) },
          afterValue: { app: slug, ...Object.fromEntries(changed.map((k) => [k, after[k]])) },
          ip: source.ip,
          userAgent: source.userAgent,
        },
        tx,
      );
      return this.shown(after, byPhase, outdated);
    });
  }
}
