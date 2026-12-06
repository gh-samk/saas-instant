import { Module } from '@nestjs/common';
import { MailModule } from '../mail/mail.module';
import { PauseService } from './pause.service';

/**
 * Pausieren und Wiederaufnehmen von Abos bei unbezahlten Rechnungen. Eigenes Modul, damit Zeitplan, Zahlungsvermerk
 * (`InvoiceModule`) und Abo-Änderung (`SubscriptionModule`) denselben Dienst nutzen, ohne einander zu importieren.
 * `PrismaModule`, `AuditModule` und `CoolifyModule` (Anbieter) sind global.
 */
@Module({
  imports: [MailModule],
  providers: [PauseService],
  exports: [PauseService],
})
export class PauseModule {}
