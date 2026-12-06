import { createHash } from 'node:crypto';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { App } from '.prisma/control-client';
import { ManifestService } from '../manifest/manifest.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Spiegelt die App-Manifeste beim Start in die Tabelle `App`.
 *
 * - Upsert nach Slug: Name, Manifesttext und -Hash folgen dem Manifest.
 * - `demoEnabled` und `trialDays` kommen NUR beim ersten Anlegen aus dem
 *   Manifest; danach gehören sie der Verwaltung (wie die Preise, siehe
 *   `PricingConfigService`) und ein Neustart überschreibt sie nicht.
 * - Fehlt das Manifest einer bekannten App, wird sie `active = false`, nie
 *   gelöscht (an ihr hängen Preise und künftig Abos).
 */
@Injectable()
export class AppsService implements OnModuleInit {
  private readonly logger = new Logger(AppsService.name);
  private syncing: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly manifest: ManifestService,
  ) {}

  onModuleInit(): Promise<void> {
    return this.ready();
  }

  /** Erst erfüllt, wenn die Spiegelung gelaufen ist (läuft höchstens einmal je Prozess). */
  ready(): Promise<void> {
    this.syncing ??= this.sync();
    return this.syncing;
  }

  async sync(): Promise<void> {
    const slugs: string[] = [];
    for (const app of this.manifest.apps) {
      const slug = app.product.slug;
      const text = this.manifest.appText(slug) ?? '';
      const manifestHash = createHash('sha256').update(text).digest('hex');
      const common = { name: app.product.name, manifestText: text, manifestHash, active: true };
      await this.prisma.app.upsert({
        where: { slug },
        create: {
          slug,
          ...common,
          demoEnabled: app.app.demoEnabled,
          trialDays: app.app.trialDays,
        },
        update: common,
      });
      slugs.push(slug);
    }
    const gone = await this.prisma.app.updateMany({
      where: { active: true, slug: { notIn: slugs } },
      data: { active: false },
    });
    this.logger.log(
      `Apps gespiegelt: ${slugs.length} aktiv${gone.count > 0 ? `, ${gone.count} ohne Manifest auf inaktiv gesetzt` : ''}.`,
    );
  }

  /** Aktive Apps, nach Slug sortiert. */
  active(): Promise<App[]> {
    return this.prisma.app.findMany({ where: { active: true }, orderBy: { slug: 'asc' } });
  }
}
