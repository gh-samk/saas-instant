import { Module } from '@nestjs/common';
import { IssuerConfigService } from '../invoices/document/issuer.config';
import { MailModule } from '../mail/mail.module';
import { ContactEmailService } from './contact-email.service';
import { ContractCheckService, PROBE_RESOLVER } from './contract-check.service';
import { resolveAll } from './ssrf-guard';
import { ORGANISATION_HTTP, organisationViaHttp } from './organisation-http';
import { OrganisationController } from './organisation.controller';
import { OrganisationSyncService } from './organisation-sync.service';

/**
 * Instanz-Vertrag 2: die Drehscheibe für die Organisationsdaten, die Kontaktadresse als Schlüssel und die Vertragsprüfung.
 * Hängt von keinem Fachmodul ab (nur Mail), damit Organisation, Instanzen, Aufnahme und Einstellungen es importieren können.
 */
@Module({
  imports: [MailModule],
  controllers: [OrganisationController],
  providers: [
    // Der Mandatswortlaut und die Gläubigerdaten der Betreiberin, dieselben wie auf der Rechnung (wie im Aufnahmemodul).
    IssuerConfigService,
    OrganisationSyncService,
    ContactEmailService,
    ContractCheckService,
    // Auswechselbar wie `METRICS_FETCH`; ausdrücklich verdrahtet, weil der Injector Vorgabewerte nicht kennt.
    { provide: ORGANISATION_HTTP, useValue: organisationViaHttp },
    { provide: PROBE_RESOLVER, useValue: resolveAll },
  ],
  exports: [OrganisationSyncService, ContactEmailService, ContractCheckService],
})
export class OrganisationModule {}
