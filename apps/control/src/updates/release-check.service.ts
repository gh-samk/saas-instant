import { Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InstanceContractService } from '../instances/instance-contract.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { PrismaService } from '../prisma/prisma.service';
import { LS_REMOTE, releaseTags, type LsRemote } from './release-source';
import { ReleaseSourceError } from './instance-update.errors';
import { VaultService } from '../vault/vault.service';

/** Eine Versionssuche, die älter ist, wird beim Entsperren nachgeholt. */
const CATCH_UP_AFTER_MS = 24 * 60 * 60 * 1000;

export interface ReleaseCheckResult {
  /** Alle freigegebenen Versionen, neueste zuerst. */
  versions: string[];
  latest: string | null;
  checkedAt: string;
}

/**
 * Ermittelt die Release-Tags der Apps (täglich und auf Abruf) und hält die höchste in `App.latestVersion` fest.
 * Schlägt der Abruf fehl, bleibt der bisherige Wert stehen — ein Netzfehler macht keine Version „unbekannt".
 */
@Injectable()
export class ReleaseCheckService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ReleaseCheckService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly instanceContract: InstanceContractService,
    @Inject(LS_REMOTE) private readonly lsRemote: LsRemote,
    @Optional() private readonly vault?: VaultService,
  ) {}

  /** Der Cron läuft bei gesperrtem Tresor nicht (`VaultCronGate`): beim Entsperren die verpasste Suche nachholen. */
  onApplicationBootstrap(): void {
    this.vault?.onUnlocked(() => {
      void this.catchUp().catch((exception: unknown) =>
        this.logger.warn(`Nachholen der Versionssuche gescheitert: ${exception instanceof Error ? exception.message : String(exception)}`),
      );
    });
  }

  /** Sucht nur Apps, deren letzte Suche fehlt oder älter als 24 Stunden ist. Fehler werden nur protokolliert. */
  async catchUp(now: Date = new Date()): Promise<void> {
    const apps = await this.prisma.app.findMany({
      where: {
        active: true,
        OR: [{ latestVersionCheckedAt: null }, { latestVersionCheckedAt: { lt: new Date(now.getTime() - CATCH_UP_AFTER_MS) } }],
      },
      select: { slug: true },
    });
    for (const { slug } of apps) {
      await this.check(slug).catch((exception: unknown) =>
        this.logger.warn(`Versionen von ${slug} nicht ermittelt: ${exception instanceof Error ? exception.message : String(exception)}`),
      );
    }
  }

  @Cron('0 45 3 * * *', { name: 'release-check' })
  async dailyRun(): Promise<void> {
    const apps = await this.prisma.app.findMany({ where: { active: true }, select: { slug: true } });
    for (const { slug } of apps) {
      await this.check(slug).catch((exception: unknown) =>
        this.logger.warn(`Versionen von ${slug} nicht ermittelt: ${exception instanceof Error ? exception.message : String(exception)}`),
      );
    }
  }

  async check(slug: string): Promise<ReleaseCheckResult> {
    const app = await this.prisma.app.findFirst({ where: { slug, active: true }, select: { id: true } });
    if (app === null) throw new AppNotFoundError(slug);
    const source = this.instanceContract.releaseSource(slug);
    if (source === null) {
      throw new ReleaseSourceError('Das Manifest der App nennt kein öffentliches https-Repository (provisioning.repository oder composeSource).');
    }
    try {
      new RegExp(source.tagPattern);
    } catch {
      throw new ReleaseSourceError('Das Tag-Muster der App (provisioning.updates.tagPattern) ist kein gültiger regulärer Ausdruck.');
    }
    let versions: string[];
    try {
      versions = releaseTags(await this.lsRemote(source.repository), source.tagPattern);
    } catch {
      // Die Ausgabe von git kann die Adresse enthalten: nur ein fester Text geht nach aussen.
      throw new ReleaseSourceError('Die Versionen ließen sich nicht abrufen (Repository nicht erreichbar oder nicht öffentlich).');
    }
    const checkedAt = new Date();
    const latest = versions[0] ?? null;
    await this.prisma.app.update({ where: { id: app.id }, data: { latestVersion: latest, latestVersionCheckedAt: checkedAt } });
    return { versions, latest, checkedAt: checkedAt.toISOString() };
  }
}
