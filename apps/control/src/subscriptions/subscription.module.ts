import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { IntakeModule } from '../intake/intake.module';
import { InvoiceModule } from '../invoices/invoice.module';
import { MailModule } from '../mail/mail.module';
import { PauseModule } from './pause.module';
import {
  SubscriptionConfidentialController,
  SubscriptionController,
} from './subscription.controller';
import { SubscriptionService } from './subscription.service';

/** Abos (Organisation x App): Phase, Preisstufe, Rhythmus, abweichender Betrag. */
@Module({
  imports: [AuthModule, IntakeModule, InvoiceModule, MailModule, PauseModule],
  controllers: [SubscriptionController, SubscriptionConfidentialController],
  providers: [SubscriptionService],
  exports: [SubscriptionService],
})
export class SubscriptionModule {}
