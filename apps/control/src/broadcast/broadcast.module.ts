import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MailModule } from '../mail/mail.module';
import { BroadcastSendController } from './broadcast-send.controller';
import { BroadcastController } from './broadcast.controller';
import { NoticeService } from './notice.service';
import { QueueService } from './queue.service';

/**
 * Mitteilungen je App. `AuthModule` wegen `SessionGuard` und `SecondFactorGuard`; `PrismaModule` und `AuditModule` sind global.
 */
@Module({
  imports: [AuthModule, MailModule],
  controllers: [BroadcastController, BroadcastSendController],
  providers: [NoticeService, QueueService],
})
export class BroadcastModule {}
