import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MailLogController } from './mail-log.controller';
import { MailLogService } from './mail-log.service';

/** Lesende Sicht auf die Systemmails (`GET /api/mail-log`). `PrismaModule` ist global. */
@Module({
  imports: [AuthModule],
  controllers: [MailLogController],
  providers: [MailLogService],
})
export class MailLogModule {}
