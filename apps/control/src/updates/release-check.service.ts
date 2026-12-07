import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InstanceContractService } from '../instances/instance-contract.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { PrismaService } from '../prisma/prisma.service';
import { LS_REMOTE, releaseTags, type LsRemote } from './release-source';
import { ReleaseSourceError } from './instance-update.errors';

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
export class ReleaseCheckService {
  private readonly logger = new Logger(ReleaseCheckService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly instanceContract: InstanceContractService,
    @Inject(LS_REMOTE) private readonly lsRemote: LsRemote,
  ) {}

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
