import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { RequireAdmin } from '../common/decorators/require-role.decorator';
import { WithoutSecondFactor } from '../common/decorators/without-second-factor.decorator';
import { RoleGuard } from '../common/guards/role.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { MailLogQueryDto } from './dto/mail-log.dto';
import { MailLogService, type MailLogDetail, type MailLogEntry } from './mail-log.service';

const READ_ONLY =
  'Rein lesend: die Liste der Systemmails (Empfänger, Betreff, Status) und der Wortlaut mit maskierten Links. ' +
  'Nur für Admins; es ändert sich nichts, und Token und Links stehen nie im Klartext in der Antwort.';

/** Mail-Protokoll: die Systemmails aus `MailDelivery`, lesend und nur für Admins. */
@Controller('mail-log')
@UseGuards(SessionGuard, RoleGuard, SecondFactorGuard)
export class MailLogController {
  constructor(private readonly log: MailLogService) {}

  @Get()
  @RequireAdmin()
  @WithoutSecondFactor(READ_ONLY)
  list(@Query() filter: MailLogQueryDto): Promise<{ entries: MailLogEntry[]; total: number; page: number; perPage: number }> {
    return this.log.list(filter);
  }

  @Get(':id')
  @RequireAdmin()
  @WithoutSecondFactor(READ_ONLY)
  detail(@Param('id', new ParseUUIDPipe()) id: string): Promise<MailLogDetail> {
    return this.log.detail(id);
  }
}
