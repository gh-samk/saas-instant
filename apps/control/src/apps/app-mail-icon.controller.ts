import { Controller, Get, Param, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ManifestService } from '../manifest/manifest.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { AllowWhileLocked } from '../vault/allow-while-locked.decorator';

/**
 * Das App-Icon für den Kopf der Kundenmails — ohne Anmeldung, denn das Mailprogramm der Empfängerin lädt es.
 * Nur PNG (SVG zeigen viele Mailprogramme nicht, ein WebP-Icon gilt hier als „kein Icon"); es ist dasselbe
 * Branding-Bild wie `product.icon`, ohne Personenbezug und ohne Geheimnis. `Cross-Origin-Resource-Policy: cross-site`,
 * weil Webmail es von einer fremden Herkunft einbettet (helmet setzt sonst `same-origin`).
 */
@Controller('apps')
export class AppMailIconController {
  constructor(private readonly manifest: ManifestService) {}

  @Get(':slug/mail-icon.png')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @AllowWhileLocked('Ein Bild aus dem Manifest: öffentlich, ohne Daten; Mails dürfen auch bei gesperrter Verwaltung ihr Icon zeigen.')
  icon(@Param('slug') slug: string, @Res() res: Response): void {
    const icon = this.manifest.icon(slug);
    if (icon === undefined || icon.mime !== 'image/png') throw new AppNotFoundError(slug);
    res.setHeader('Content-Type', icon.mime);
    res.setHeader('Content-Length', String(icon.data.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-site');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).end(icon.data);
  }
}
