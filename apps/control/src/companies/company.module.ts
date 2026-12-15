import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CompanyConfidentialController } from './company-confidential.controller';
import { CompanyController } from './company.controller';
import { InvoiceModule } from '../invoices/invoice.module';
import { OrganisationModule } from '../organisation/organisation.module';
import { CompanyService } from './company.service';

/**
 * Organisationen (Etappe 2).
 *
 * `AuthModule` wird importiert, weil der `SessionGuard` den `SitzungService`
 * braucht; `PrismaModule` und `AuditModule` sind global.
 */
@Module({
  imports: [AuthModule, InvoiceModule, OrganisationModule],
  controllers: [CompanyController, CompanyConfidentialController],
  providers: [CompanyService],
  exports: [CompanyService],
})
export class CompanyModule {}
