import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { SessionUser } from '../auth/session.service';
import { LoggedInUser } from '../common/decorators/logged-in-user.decorator';
import { SessionGuard } from '../common/guards/session.guard';
import { NoticeDto } from './dto/broadcast.dto';
import { signPreview } from './preview-token';
import type { NoticePreview } from './notice.service';
import { NoticeService } from './notice.service';

/**
 * Mitteilungen je App, Vorschau: Empfängerzahl und Aussehen der Mail. Verschickt nichts, deshalb genügt die Sitzung.
 * POST, weil Betreff und Text im Body stehen.
 */
@Controller('broadcast')
@UseGuards(SessionGuard)
export class BroadcastController {
  constructor(private readonly notices: NoticeService) {}

  @Post('notices/preview')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async preview(@Body() dto: NoticeDto, @LoggedInUser() user: SessionUser): Promise<NoticePreview & { previewToken: string }> {
    const preview = await this.notices.preview(dto.appSlug, dto.subject, dto.text);
    return { ...preview, previewToken: signPreview({ appSlug: dto.appSlug, subject: dto.subject, text: dto.text, userId: user.id }) };
  }
}
