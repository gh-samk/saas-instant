import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { createHash } from 'crypto';
import type { Request } from 'express';
import type { SessionUser } from '../auth/session.service';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { EvidenceAlways } from '../common/decorators/evidence-always.decorator';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { sourceFrom } from '../common/inquiry-source';
import { NoticeSendDto } from './dto/broadcast.dto';
import { PreviewMismatchError } from './broadcast.errors';
import { NoticeService } from './notice.service';
import { previewMatches } from './preview-token';

/**
 * Das Absenden einer Mitteilung — hinter dem zweiten Faktor: Eine verschickte Mail lässt sich nicht zurückholen, und wer
 * mit einem erbeuteten Sitzungs-Cookie eine Mitteilung einstellt, schreibt im Namen der App an alle ihre Kundinnen.
 * POST, weil der `SecondFactorGuard` den Nachweis aus dem Body liest. Es geht hier noch nichts hinaus: die Mails
 * versendet die Warteschlange einzeln (`QueueService`).
 */
@Controller('broadcast')
@UseGuards(SessionGuard, SecondFactorGuard)
export class BroadcastSendController {
  constructor(private readonly notices: NoticeService) {}

  @Post('notices/send')
  @HttpCode(200)
  @EvidenceAlways(
    'Eine verschickte Mitteilung geht im Namen der App an alle ihre Kundinnen und lässt sich nicht zurückholen. ' +
      'Das Frischefenster der Sitzung reicht dafür nicht: Der Nachweis kommt bei jedem Absenden.',
  )
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async send(
    @Body() dto: NoticeSendDto,
    @LoggedInUser() user: SessionUser,
    @Req() req: Request,
  ): Promise<{ enqueued: number; alreadyEnqueued: boolean }> {
    if (!previewMatches(dto.previewToken, { appSlug: dto.appSlug, subject: dto.subject, text: dto.text, userId: user.id })) {
      throw new PreviewMismatchError();
    }
    return this.notices.enqueue(dto.appSlug, dto.subject, dto.text, { userId: user.id, name: user.username }, sourceFrom(req), createHash('sha256').update(dto.previewToken).digest('hex'));
  }
}
