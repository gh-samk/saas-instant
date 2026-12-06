import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ManifestService } from '../manifest/manifest.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Identität der Verwaltung: die Singleton-Zeile `Installation` trägt den Namen
 * der Verwaltung. Es gibt KEINE Bindung an eine App: Eine Verwaltung betreut
 * viele Apps (Tabelle `App`), deshalb gibt es keine Sperre auf einen Slug.
 */
@Injectable()
export class InstallationService implements OnApplicationBootstrap {
  private readonly logger = new Logger(InstallationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly manifest: ManifestService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.register();
  }

  async register(): Promise<void> {
    const name = this.manifest.displayName;
    // Singleton ohne Wettlauf: parallele Erststarts legen höchstens einmal an.
    await this.prisma.installation.createMany({
      data: [{ id: 'singleton', name }],
      skipDuplicates: true,
    });
    const row = await this.prisma.installation.findUnique({ where: { id: 'singleton' } });
    if (!row) {
      throw new Error('Installation konnte nicht gelesen werden (Tabelle "Installation").');
    }
    if (row.name !== name) {
      await this.prisma.installation.update({ where: { id: 'singleton' }, data: { name } });
    }
    this.logger.log(`Verwaltung "${name}" eingetragen.`);
  }
}
