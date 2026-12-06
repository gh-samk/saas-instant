import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { AppKeyService } from '../apps/app-key.service';
import { InquiryKeyError } from './public.errors';
import { KEY_HEADER } from './key';

/**
 * Der Schutz des öffentlichen Anfrageweges JE APP.
 *
 * Der Schlüssel im Header gehört genau der App im Pfad (`/public/apps/:slug/…`); der eines anderen Apps
 * gilt nicht. Er wird vom Proxy der jeweiligen Webseite gesetzt, nie im Browser. Ob die App unbekannt, abgeschaltet
 * oder ohne Schlüssel ist, wird NICHT unterschieden: alles antwortet wie ein falscher Schlüssel. Jeder
 * abgewiesene Versuch steht als Warnung im Log (ohne Schlüssel); das Audit-Log kennt keinen Löschweg und bliebe sonst mit Fremdeingaben gefüllt.
 */
@Injectable()
export class AppInquiryKeyGuard implements CanActivate {
  private readonly logger = new Logger(AppInquiryKeyGuard.name);

  constructor(private readonly keys: AppKeyService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const slug = String(req.params['slug'] ?? '');
    const included = req.headers[KEY_HEADER];
    const value = Array.isArray(included) ? undefined : included;

    if (!(await this.keys.verify(slug, value))) {
      this.logger.warn(`Anfrage mit ungültigem Schlüssel abgewiesen (App ${JSON.stringify(slug.slice(0, 64))}, Adresse ${req.ip ?? 'unbekannt'}).`);
      throw new InquiryKeyError();
    }
    return true;
  }
}
