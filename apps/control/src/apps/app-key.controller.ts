import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { SessionUser } from '../auth/session.service';
import { EvidenceAlways } from '../common/decorators/evidence-always.decorator';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { RequireAdmin } from '../common/decorators/require-role.decorator';
import { RoleGuard } from '../common/guards/role.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { sourceFrom } from '../common/inquiry-source';
import { EvidenceDto } from '../companies/dto/company.dto';
import { AppKeyService } from './app-key.service';

/**
 * Anfrage-Schlüssel einer App erzeugen oder rotieren. Der Klartext steht nur in der Antwort dieser
 * Route – wer ihn verliert, rotiert. Admin, zweiter Faktor bei jedem Aufruf (wie der Einrichtungslink).
 */
@Controller('apps')
@UseGuards(SessionGuard, RoleGuard, SecondFactorGuard)
export class AppKeyController {
  constructor(private readonly keys: AppKeyService) {}

  @Post(':slug/inquiry-key')
  @HttpCode(200)
  @RequireAdmin()
  @EvidenceAlways(
    'Der Schlüssel öffnet den öffentlichen Anfrageweg dieser App. Er wird hier genau einmal ausgegeben, ' +
      'deshalb weist sich auch eine frisch angemeldete Sitzung noch einmal aus.',
  )
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async rotate(
    @LoggedInUser() user: SessionUser,
    @Param('slug') slug: string,
    @Body() _evidence: EvidenceDto,
    @Req() req: Request,
  ): Promise<{ slug: string; key: string; rotatedAt: string }> {
    return this.keys.rotate(slug, { userId: user.id, name: user.username }, sourceFrom(req));
  }
}
