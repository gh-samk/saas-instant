import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { SessionUser } from '../auth/session.service';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { RequireAdmin } from '../common/decorators/require-role.decorator';
import { WithoutSecondFactor } from '../common/decorators/without-second-factor.decorator';
import { RoleGuard } from '../common/guards/role.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { sourceFrom } from '../common/inquiry-source';
import { ReleaseCheckService, type ReleaseCheckResult } from '../updates/release-check.service';
import { AppSettingsService } from './app-settings.service';
import type { AppSettingsResponse } from './app-settings.service';
import { AppMailTemplateService } from './app-mail-template.service';
import type { AppMailTemplateResponse } from './app-mail-template.service';
import { AppMailTemplateDto, AppSettingsUpdateDto, ContractCheckDto } from './dto/app-settings.dto';
import { ContractCheckService, type ContractCheckResult } from '../organisation/contract-check.service';

/**
 * Einstellungen → Apps. Schutz wie bei den Preisen: Lesen nur mit Sitzung,
 * Speichern als Admin hinter dem zweiten Faktor (die Dauer der Testphase
 * bestimmt, wann die Abrechnung beginnt).
 */
@Controller('settings/apps')
@UseGuards(SessionGuard, RoleGuard, SecondFactorGuard)
export class AppSettingsController {
  constructor(
    private readonly settings: AppSettingsService,
    private readonly mails: AppMailTemplateService,
    private readonly releases: ReleaseCheckService,
    private readonly contract: ContractCheckService,
  ) {}

  @Get()
  @WithoutSecondFactor('Rein lesend: Demo-Schalter und Testdauer enthalten keine Geheimnisse und keinen Personenbezug.')
  list(): Promise<AppSettingsResponse[]> {
    return this.settings.list();
  }

  @RequireAdmin()
  @Patch(':slug')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  update(
    @LoggedInUser() user: SessionUser,
    @Param('slug') slug: string,
    @Body() dto: AppSettingsUpdateDto,
    @Req() req: Request,
  ): Promise<AppSettingsResponse> {
    return this.settings.update(slug, dto, user, sourceFrom(req));
  }

  /**
   * „Versionen neu ermitteln": fragt das öffentliche Repository der App nach den Release-Tags und hält die höchste
   * fest. Die Antwort listet alle Versionen (neueste zuerst) — daraus bildet die Oberfläche die Auswahl beim Anlegen.
   */
  @RequireAdmin()
  @Post(':slug/versions/check')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @WithoutSecondFactor('Liest nur Release-Tags eines öffentlichen Repositorys und merkt sich die höchste; ändert keine Instanz.')
  checkVersions(@Param('slug') slug: string): Promise<ReleaseCheckResult> {
    return this.releases.check(slug);
  }

  /**
   * „Vertrag prüfen": probiert den Instanz-Vertrag 2 gegen eine Probe-Instanz aus (lesen, Schema, schreiben, Signatur).
   * Mit zweitem Faktor: Das Token der Probe-Instanz geht an eine vom Admin genannte Adresse, und die Probe schreibt dort.
   */
  @RequireAdmin()
  @Post(':slug/contract/check')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  checkContract(
    @LoggedInUser() user: SessionUser,
    @Param('slug') slug: string,
    @Body() dto: ContractCheckDto,
    @Req() req: Request,
  ): Promise<ContractCheckResult> {
    return this.contract.check(slug, dto, { userId: user.id, name: user.username }, sourceFrom(req));
  }

  // Ohne zweiten Faktor, wie `GET /settings/apps`: rein lesend und nur für Admin; die Vorlagen enthalten Platzhalter,
  // keine Geheimnisse und keinen Personenbezug. Schreiben (PUT/DELETE) bleibt hinter dem zweiten Faktor.
  @RequireAdmin()
  @Get(':slug/mails')
  @WithoutSecondFactor('Rein lesend: Mailvorlagen enthalten Platzhalter, keine Geheimnisse und keinen Personenbezug.')
  listMails(@Param('slug') slug: string): Promise<AppMailTemplateResponse[]> {
    return this.mails.list(slug);
  }

  @RequireAdmin()
  @Put(':slug/mails/:kind')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  saveMail(
    @LoggedInUser() user: SessionUser,
    @Param('slug') slug: string,
    @Param('kind') kind: string,
    @Body() dto: AppMailTemplateDto,
    @Req() req: Request,
  ): Promise<AppMailTemplateResponse> {
    return this.mails.save(slug, kind, dto, user, sourceFrom(req));
  }

  @RequireAdmin()
  @Delete(':slug/mails/:kind')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  resetMail(
    @LoggedInUser() user: SessionUser,
    @Param('slug') slug: string,
    @Param('kind') kind: string,
    @Req() req: Request,
  ): Promise<AppMailTemplateResponse> {
    return this.mails.reset(slug, kind, user, sourceFrom(req));
  }
}
