import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InstanceModule } from '../instances/instance.module';
import { InvoiceModule } from '../invoices/invoice.module';
import { OrganisationModule } from '../organisation/organisation.module';
import { AppMailTemplateService } from './app-mail-template.service';
import { AppSettingsController } from './app-settings.controller';
import { AppSettingsService } from './app-settings.service';
import { PriceSettingsService } from './price-settings.service';
import { PricesController } from './prices.controller';
import { IssuerSettingsController, PublicLogoController } from './issuer.controller';

/**
 * Einstellungen der Verwaltung, die über das eigene Konto hinausgehen
 * (derzeit: Preise). `PrismaModule` und `AuditModule` sind global.
 */
@Module({
  imports: [AuthModule, InvoiceModule, InstanceModule, OrganisationModule],
  controllers: [PricesController, AppSettingsController, IssuerSettingsController, PublicLogoController],
  providers: [PriceSettingsService, AppSettingsService, AppMailTemplateService],
})
export class SettingsModule {}
