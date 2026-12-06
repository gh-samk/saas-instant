import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { WithoutSecondFactor } from '../common/decorators/without-second-factor.decorator';
import { RoleGuard } from '../common/guards/role.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { ManifestService } from '../manifest/manifest.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';

/**
 * Das App-Icon aus dem Manifest (`product.icon`), für `<img src>` der Oberfläche. Die Datei ist beim Laden des
 * Manifests geprüft (Pfad, Symlinks, Größe, Inhalt). Ein SVG wird nur als Bild ausgeliefert: festes Content-Type,
 * `nosniff` und eine CSP mit `sandbox` und ohne Skript, damit auch ein direkter Aufruf nichts ausführt.
 */
@Controller('apps')
@UseGuards(SessionGuard, RoleGuard, SecondFactorGuard)
export class AppIconController {
  constructor(private readonly manifest: ManifestService) {}

  @Get(':slug/icon')
  @WithoutSecondFactor('Rein lesend: ein Bild aus dem Manifest, ohne Personenbezug und ohne Geheimnis.')
  icon(@Param('slug') slug: string, @Res() res: Response): void {
    const icon = this.manifest.icon(slug);
    if (icon === undefined) throw new AppNotFoundError(slug);
    res.setHeader('Content-Type', icon.mime);
    res.setHeader('Content-Length', String(icon.data.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.status(200).end(icon.data);
  }
}
