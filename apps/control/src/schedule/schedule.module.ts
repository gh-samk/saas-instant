import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PauseModule } from '../subscriptions/pause.module';
import { TrialReminderModule } from '../subscriptions/trial-reminder.module';
import { ScheduleController } from './schedule.controller';
import { ScheduleService } from './schedule.service';

@Module({
  imports: [AuthModule, PauseModule, TrialReminderModule],
  controllers: [ScheduleController],
  providers: [ScheduleService],
  exports: [ScheduleService],
})
export class ScheduleModule {}
