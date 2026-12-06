import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { SessionUser } from '../auth/session.service';
import { sourceFrom } from '../common/inquiry-source';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { SessionGuard } from '../common/guards/session.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { Throttle } from '@nestjs/throttler';
import { EvidenceDto } from '../companies/dto/company.dto';
import type { IntakeLinkSend } from '../intake/intake-send.service';
import {
  SubscriptionAmountDto,
  SubscriptionCreateDto,
  SubscriptionUpdateDto,
  TrialExtensionDto,
} from './dto/subscription.dto';
import type { SubscriptionResponse } from './subscription.response';
import { SubscriptionService, type TrialExtensionNotice } from './subscription.service';

const actorOf = (user: SessionUser) => ({ userId: user.id, name: user.username });

/**
 * Abos einer Organisation und ihre Phasenwechsel.
 *
 * SCHUTZ wie am `CompanyController`: Sitzung und CSRF, kein zweiter Faktor.
 * Phase, Preisstufe und Rhythmus zu ändern ist folgenlos für den Zugang und
 * vollständig im Audit-Log und im Verlauf sichtbar. Der abweichende Betrag liegt
 * dagegen hinter dem zweiten Faktor (`SubscriptionConfidentialController`).
 */
@Controller()
@UseGuards(SessionGuard)
export class SubscriptionController {
  constructor(private readonly subscriptions: SubscriptionService) {}

  @Get('companies/:id/subscriptions')
  async list(@Param('id') id: string): Promise<SubscriptionResponse[]> {
    return this.subscriptions.list(id);
  }

  @Post('companies/:id/subscriptions')
  @HttpCode(201)
  async create(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: SubscriptionCreateDto,
    @Req() req: Request,
  ): Promise<SubscriptionResponse> {
    return this.subscriptions.create(id, dto, actorOf(user), sourceFrom(req));
  }

  /**
   * Phasenwechsel und Vertragsfelder eines Abos. Die Antwort trägt das
   * Versandergebnis des Aufnahmelinks mit (beim Wechsel auf `trial`).
   */
  @Patch('subscriptions/:id')
  async update(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: SubscriptionUpdateDto,
    @Req() req: Request,
  ): Promise<SubscriptionResponse & { intakeLink: IntakeLinkSend | null }> {
    return this.subscriptions.update(id, dto, actorOf(user), sourceFrom(req));
  }

  /** Verlängert die laufende Testphase von Hand; Begründung ist Pflicht und steht im Verlauf. Antwort mit `notified`/`notifyReason` zur Kundenmail. */
  @Post('subscriptions/:id/trial-extension')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async extendTrial(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: TrialExtensionDto,
    @Req() req: Request,
  ): Promise<SubscriptionResponse & TrialExtensionNotice> {
    return this.subscriptions.extendTrial(id, dto, actorOf(user), sourceFrom(req));
  }
}

/** Der abweichende Betrag eines Abos — hinter dem zweiten Faktor, wie die Zahlungsdaten ([W4]). */
@Controller('subscriptions')
@UseGuards(SessionGuard, SecondFactorGuard)
export class SubscriptionConfidentialController {
  constructor(private readonly subscriptions: SubscriptionService) {}

  /** Zeigt den abweichenden Betrag. Der Zugriff selbst steht im Audit-Log. */
  @Post(':id/payment-details/reveal')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async amount(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() _dto: EvidenceDto,
    @Req() req: Request,
  ): Promise<{ subscriptionId: string; customAmount: string | null }> {
    return this.subscriptions.amount(id, actorOf(user), sourceFrom(req));
  }

  @Patch(':id/payment-details')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async setAmount(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() dto: SubscriptionAmountDto,
    @Req() req: Request,
  ): Promise<SubscriptionResponse> {
    return this.subscriptions.setAmount(id, dto, actorOf(user), sourceFrom(req));
  }
}
