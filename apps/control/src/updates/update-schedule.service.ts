import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { InstanceUpdateService } from './instance-update.service';
import { updateAvailable } from './release-source';

export interface AutoUpdateResult {
  /** Apps mit Schalter „automatisch aktualisieren". */
  apps: number;
  updated: number;
  failed: number;
  /** Apps, deren Automatik in diesem Lauf nach dem ersten Fehlschlag angehalten wurde. */
  stopped: string[];
}

const AUTOMATIC = { userId: null, name: 'update-automatik' };

/**
 * Die nächtliche Aktualisierung (05:00, nach Sicherung, Zeitplan und Kennzahlenabruf).
 *
 * Je App mit Schalter `autoUpdate` werden alle veralteten, aktiven Instanzen NACHEINANDER aktualisiert. Nach dem
 * ersten Fehlschlag einer App stoppt die Automatik für diese App in dieser Nacht. Instanzen mit fehlgeschlagenem
 * Update (`failed`) übergeht sie, bis jemand es von Hand erledigt hat. Aus, solange `CONTROL_AUTO_UPDATE_ENABLED`
 * nicht `ja` ist.
 */
@Injectable()
export class UpdateScheduleService {
  private readonly logger = new Logger(UpdateScheduleService.name);
  private runs = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly updates: InstanceUpdateService,
  ) {}

  @Cron('0 0 5 * * *', { name: 'instance-auto-update' })
  async dailyRun(): Promise<void> {
    if (this.config.get<string>('CONTROL_AUTO_UPDATE_ENABLED', 'nein') !== 'ja') return;
    if (this.runs) {
      this.logger.warn('Die vorige automatische Aktualisierung läuft noch.');
      return;
    }
    this.runs = true;
    try {
      const result = await this.run();
      this.logger.log(`Automatische Updates: ${result.updated} aktualisiert, ${result.failed} fehlgeschlagen, ${result.stopped.length} App(s) angehalten.`);
    } finally {
      this.runs = false;
    }
  }

  async run(): Promise<AutoUpdateResult> {
    const apps = await this.prisma.app.findMany({
      where: { active: true, autoUpdate: true, latestVersion: { not: null } },
      select: { id: true, slug: true, latestVersion: true },
      orderBy: { slug: 'asc' },
    });
    const result: AutoUpdateResult = { apps: apps.length, updated: 0, failed: 0, stopped: [] };
    for (const app of apps) {
      const instances = await this.prisma.instance.findMany({
        where: { status: 'active', deletedAt: null, providerRef: { not: null }, updateState: 'idle', adoptingSince: null, subscription: { appId: app.id } },
        select: { subscriptionId: true, subdomain: true, deployedVersion: true },
        orderBy: { subdomain: 'asc' },
      });
      for (const instance of instances.filter((i) => updateAvailable(i.deployedVersion, app.latestVersion))) {
        try {
          if ((await this.updates.runNow(instance.subscriptionId, AUTOMATIC)) === 'success') {
            result.updated += 1;
            continue;
          }
          result.failed += 1;
          result.stopped.push(app.slug);
          break;
        } catch (exception) {
          // Die Sperre war schon gesetzt oder die Instanz hat sich geändert: kein Fehlschlag des Updates.
          this.logger.warn(`Update von ${instance.subdomain} übersprungen: ${exception instanceof Error ? exception.message : String(exception)}`);
        }
      }
    }
    return result;
  }
}
