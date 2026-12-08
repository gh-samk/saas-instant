import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AppIconController } from './app-icon.controller';
import { AppMailIconController } from './app-mail-icon.controller';
import { AppKeyController } from './app-key.controller';
import { AppKeyService } from './app-key.service';
import { AppsService } from './apps.service';

/** Die Apps der Verwaltung: Spiegelung der App-Manifeste in die Datenbank und ihr Anfrage-Schlüssel. */
@Global()
@Module({
  imports: [AuthModule],
  controllers: [AppKeyController, AppIconController, AppMailIconController],
  providers: [AppsService, AppKeyService],
  exports: [AppsService, AppKeyService],
})
export class AppsModule {}
