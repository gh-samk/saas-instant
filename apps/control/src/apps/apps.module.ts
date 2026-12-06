import { Global, Module } from '@nestjs/common';
import { AppsService } from './apps.service';

/** Die Apps der Verwaltung: Spiegelung der App-Manifeste in die Datenbank. */
@Global()
@Module({ providers: [AppsService], exports: [AppsService] })
export class AppsModule {}
