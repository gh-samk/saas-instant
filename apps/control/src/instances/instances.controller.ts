import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SessionGuard } from '../common/guards/session.guard';
import { InstanceListQueryDto } from './dto/instance.dto';
import { InstanceService } from './instance.service';
import type { InstanceListenEntry } from './instance.types';
import { ReleaseCheckService } from '../updates/release-check.service';

/**
 * Die Übersicht aller Instanzen — der Menüpunkt „Instanzen".
 *
 * NUR LESEND, hinter der Sitzung. Er zeigt Subdomain, Status und
 * Organisation und führt in den Reiter „Instanz" der jeweiligen
 * Organisation; alles, was dort geschieht (anlegen, archivieren,
 * Einrichtungslink), bleibt dort und hinter den Schranken, die es dort hat.
 *
 * Gelöschte Instanzen (Eckdatensatz, `deletedAt`) bleiben ohne Filter ausgeblendet: `?deleted=include|only`.
 * `?companyId=` begrenzt auf eine Organisation.
 *
 * Ein eigener Controller unter `/instances`, weil der bestehende
 * `InstanceController` unter `/companies/:id/instanz` hängt — eine Liste
 * über alle Organisationen gehört nicht unter eine einzelne.
 */
@Controller('instances')
@UseGuards(SessionGuard)
export class InstancesController {
  constructor(
    private readonly instances: InstanceService,
    private readonly releases: ReleaseCheckService,
  ) {}

  @Get()
  async list(@Query() filter: InstanceListQueryDto): Promise<InstanceListenEntry[]> {
    return this.instances.all(filter);
  }

  /**
   * Die wirklich neueste Release-Version einer App, für den Anlegen-Dialog. POST, weil der Abruf extern geht und `App.latestVersion` fortschreibt (CSRF-Schutz greift). Dieselbe Berechtigung wie das Anlegen
   * (jede Sitzung, nicht nur Admin). Antwortet nur mit der Version — weder Repository-Adresse noch Fehlertext von git;
   * scheitert der Abruf, kommt ein Fehler, und der Dialog nimmt den gespeicherten Wert.
   */
  @Post('latest-version/:slug')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async latestVersion(@Param('slug') slug: string): Promise<{ latest: string | null }> {
    return { latest: (await this.releases.check(slug)).latest };
  }
}
