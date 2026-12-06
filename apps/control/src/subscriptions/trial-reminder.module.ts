import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module';
import { TrialReminderService } from './trial-reminder.service';

/** Erinnerungen zum Ende der Testphase (vom nächtlichen Zeitplan aufgerufen). */
@Module({
  imports: [MailModule],
  providers: [TrialReminderService],
  exports: [TrialReminderService],
})
export class TrialReminderModule {}
