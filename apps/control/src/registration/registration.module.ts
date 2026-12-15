import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InstanceModule } from '../instances/instance.module';
import { MailModule } from '../mail/mail.module';
import { SubscriptionModule } from '../subscriptions/subscription.module';
import { RegistrationController, RegistrationDecisionController, RegistrationDetailController } from './registration.controller';
import { RegistrationPublicController } from './registration-public.controller';
import { RegistrationService } from './registration.service';

/**
 * Registrierung über den öffentlichen Anfrageweg nach der Anfrage: Bestätigungslink,
 * Instanzanlage, Freigabe. Eigenes Modul, weil es Instanzen und Abos verbindet, ohne dass eines
 * davon das andere importieren muss.
 */
@Module({
  imports: [AuthModule, InstanceModule, MailModule, SubscriptionModule],
  controllers: [RegistrationPublicController, RegistrationController, RegistrationDecisionController, RegistrationDetailController],
  providers: [RegistrationService],
})
export class RegistrationModule {}
