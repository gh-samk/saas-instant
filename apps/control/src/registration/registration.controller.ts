import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import type { SessionUser } from '../auth/session.service';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { RequireAdmin } from '../common/decorators/require-role.decorator';
import { RoleGuard } from '../common/guards/role.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { sourceFrom } from '../common/inquiry-source';
import { ApproveDto, RejectDto } from '../companies/dto/company.dto';
import { WithoutSecondFactor } from '../common/decorators/without-second-factor.decorator';
import type { SubscriptionResponse } from '../subscriptions/subscription.response';
import { RegistrationService, type RegistrationDetail } from './registration.service';

const actorOf = (user: SessionUser) => ({ userId: user.id, name: user.username });

/** Die Bestätigungsmail eines Abos durch das Personal auslösen (Weg 2). */
@Controller('subscriptions')
@UseGuards(SessionGuard)
export class RegistrationController {
  constructor(private readonly registration: RegistrationService) {}

  @Post(':id/confirmation-request')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async request(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Req() req: Request,
  ): Promise<{ sent: boolean; email: string }> {
    return this.registration.requestConfirmation(id, actorOf(user), sourceFrom(req));
  }
}

/**
 * Freigabe und Absage einer zahlenden Buchung. Die Freigabe legt eine Instanz an und setzt das Abo auf zahlend
 * (ab dann laufen Rechnungen); die Absage beendet das Abo. Beides folgenreich und nicht zurückzunehmen — deshalb
 * Rolle admin und zweiter Faktor, wie das Anlegen einer Wiederherstellung.
 */
@Controller('subscriptions')
@UseGuards(SessionGuard, RoleGuard, SecondFactorGuard)
export class RegistrationDecisionController {
  constructor(private readonly registration: RegistrationService) {}

  @Post(':id/approve')
  @HttpCode(200)
  @RequireAdmin()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async approve(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() body: ApproveDto,
    @Req() req: Request,
  ): Promise<SubscriptionResponse> {
    return this.registration.approve(id, actorOf(user), sourceFrom(req), body.priceTierKey);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequireAdmin()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async reject(
    @LoggedInUser() user: SessionUser,
    @Param('id') id: string,
    @Body() body: RejectDto,
    @Req() req: Request,
  ): Promise<SubscriptionResponse> {
    return this.registration.reject(id, actorOf(user), sourceFrom(req), body.reason);
  }
}

/** Angaben der Registrierung (Nachricht, Zustimmungsnachweis) zur Prüfung vor Freigabe oder Absage. */
@Controller('registrations')
@UseGuards(SessionGuard, RoleGuard, SecondFactorGuard)
export class RegistrationDetailController {
  constructor(private readonly registration: RegistrationService) {}

  @Get(':subscriptionId')
  @RequireAdmin()
  @WithoutSecondFactor('Rein lesend: Nachricht und Zustimmungsnachweis einer Registrierung; nur für Admins, es ändert sich nichts.')
  detail(@Param('subscriptionId', new ParseUUIDPipe()) subscriptionId: string): Promise<RegistrationDetail> {
    return this.registration.detail(subscriptionId);
  }
}
