import { Module } from '@nestjs/common';
import { InstallationService } from './installation.service';

/** Identität der Verwaltung (siehe InstallationService). */
@Module({ providers: [InstallationService] })
export class InstallationModule {}
