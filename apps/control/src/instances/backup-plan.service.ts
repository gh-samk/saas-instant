import { Injectable } from '@nestjs/common';
import type { AgentInstance } from '../backup-settings/backup-agent.types';
import { ManifestService } from '../manifest/manifest.service';
import { DEFAULT_RETENTION_YEARS } from '../manifest/sections/billing';
import { PrismaService } from '../prisma/prisma.service';
import { agentInstanceFor } from './backup-plan';
import { expiredArchiveProviderGone } from './expired-archive';
import { PurgeService } from './purge.service';

export interface BackupPlanResponse {
  retentionYears: number;
  instances: AgentInstance[];
  /** Subdomains, deren `instances/<subdomain>/` der Agent im Ziel löschen soll (ältere Agenten ignorieren das Feld). */
  purge: string[];
}

/**
 * Der Sicherungsplan für den Agent: welche Instanzen er sichern soll und wo
 * ihre Daten liegen. Nur LESEND; ohne Geheimnisse.
 */
@Injectable()
export class BackupPlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly manifest: ManifestService,
    private readonly purgeService: PurgeService,
  ) {}

  /**
   * Aufbewahrungsfrist der Rechnungen in Jahren (Manifest `billing.retentionYears`,
   * Standard 8). Der Agent richtet die Aufbewahrung des Rechnungsarchivs danach.
   */
  retentionYears(): number {
    const years = this.manifest.admin.billing.retentionYears;
    return typeof years === 'number' && Number.isInteger(years) && years >= 1
      ? years
      : DEFAULT_RETENTION_YEARS;
  }

  /** Die Antwort von `GET /api/internal/backup-plan`. */
  async response(): Promise<BackupPlanResponse> {
    return {
      retentionYears: this.retentionYears(),
      instances: await this.plan(),
      // Läuft die Löschung nicht (abgeschaltet oder Tresor gesperrt), bleibt die Liste leer.
      purge: this.purgeService.isActive() ? await this.subdomainsDue() : [],
    };
  }

  /** Archivierte Instanzen beendeter Organisationen nach Ablauf der Löschfrist, deren Coolify-Anwendung schon weg ist. */
  async subdomainsDue(): Promise<string[]> {
    const rows = await this.prisma.instance.findMany({
      where: expiredArchiveProviderGone(),
      orderBy: { subdomain: 'asc' },
      select: { subdomain: true },
    });
    return rows.map((row) => row.subdomain);
  }

  async plan(): Promise<AgentInstance[]> {
    const instances = await this.prisma.instance.findMany({
      where: { status: 'active' },
      orderBy: { subdomain: 'asc' },
      select: {
        subdomain: true,
        providerRef: true,
        subscription: { select: { app: { select: { slug: true } } } },
      },
    });
    return instances
      .map((instance) => {
        // Je App ihr eigener Abschnitt; ohne ihn weiß niemand, wo die Daten
        // liegen — diese Instanz steht dann nicht im Plan.
        const backup = this.manifest.app(instance.subscription.app.slug)?.provisioning.backup ?? null;
        return backup === null ? null : agentInstanceFor(backup, instance);
      })
      .filter((entry): entry is AgentInstance => entry !== null);
  }
}
