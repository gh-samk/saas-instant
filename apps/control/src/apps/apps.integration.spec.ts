import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { disconnect, prisma } from '../test-support/company-provisioning';
import { appManifestText, manifestDir, manifestServiceFor } from '../test-support/manifest-dir';
import { AppsService } from './apps.service';

/**
 * Spiegelung der App-Manifeste in die Tabelle `App` gegen eine echte Datenbank.
 */

jest.setTimeout(60_000);

const EXAMPLE = join(__dirname, '..', '..', '..', '..', 'manifest.example');

const settings = (demo: boolean, days: number) =>
  `app:\n  demo:\n    enabled: ${demo}\n  trial:\n    days: ${days}\n`;

async function clear(): Promise<void> {
  await prisma.priceTier.deleteMany();
  await prisma.priceList.deleteMany();
  await prisma.app.deleteMany();
}

function serviceFor(files: Record<string, string>): AppsService {
  return new AppsService(prisma, manifestServiceFor(manifestDir(files)));
}

describe('Apps aus den Manifesten spiegeln (Integration)', () => {
  beforeEach(clear);
  afterAll(async () => {
    await clear();
    await disconnect();
  });

  it('legt eine App je Manifest an, mit Name, Text, Hash und den Startwerten', async () => {
    const text = appManifestText('alpha', settings(true, 30));
    await serviceFor({ 'apps/alpha.yaml': text }).sync();

    const row = await prisma.app.findUniqueOrThrow({ where: { slug: 'alpha' } });
    expect(row).toMatchObject({
      name: 'App alpha',
      manifestText: text,
      manifestHash: createHash('sha256').update(text).digest('hex'),
      active: true,
      demoEnabled: true,
      trialDays: 30,
    });
  });

  it('übernimmt demoEnabled und trialDays nur beim ersten Anlegen', async () => {
    await serviceFor({ 'apps/alpha.yaml': appManifestText('alpha', settings(false, 14)) }).sync();
    // Die Verwaltung ändert die Werte ...
    await prisma.app.update({ where: { slug: 'alpha' }, data: { demoEnabled: true, trialDays: 21 } });

    // ... und ein Neustart mit geändertem Manifest überschreibt sie nicht, zieht aber Name und Text nach.
    const changed = appManifestText('alpha', settings(false, 99)).replace('App alpha', 'Alpha neu');
    await serviceFor({ 'apps/alpha.yaml': changed }).sync();

    const row = await prisma.app.findUniqueOrThrow({ where: { slug: 'alpha' } });
    expect(row).toMatchObject({ name: 'Alpha neu', manifestText: changed, demoEnabled: true, trialDays: 21 });
    expect(await prisma.app.count()).toBe(1);
  });

  it('setzt eine App ohne Manifest auf inaktiv und löscht sie nie; ein neues Manifest aktiviert sie wieder', async () => {
    await serviceFor({
      'apps/alpha.yaml': appManifestText('alpha'),
      'apps/beta.yaml': appManifestText('beta'),
    }).sync();

    await serviceFor({ 'apps/alpha.yaml': appManifestText('alpha') }).sync();
    const rows = await prisma.app.findMany({ orderBy: { slug: 'asc' } });
    expect(rows.map((r) => [r.slug, r.active])).toEqual([
      ['alpha', true],
      ['beta', false],
    ]);

    await serviceFor({
      'apps/alpha.yaml': appManifestText('alpha'),
      'apps/beta.yaml': appManifestText('beta'),
    }).sync();
    expect((await prisma.app.findUniqueOrThrow({ where: { slug: 'beta' } })).active).toBe(true);
  });

  it('ohne App-Manifeste werden alle bekannten Apps inaktiv', async () => {
    await serviceFor({ 'apps/alpha.yaml': appManifestText('alpha') }).sync();
    await serviceFor({}).sync();
    expect((await prisma.app.findUniqueOrThrow({ where: { slug: 'alpha' } })).active).toBe(false);
    expect(await new AppsService(prisma, manifestServiceFor('/nicht/da')).active()).toEqual([]);
  });

  it('spiegelt das Beispielverzeichnis; active() liefert nur aktive Apps nach Slug', async () => {
    const service = new AppsService(prisma, manifestServiceFor(EXAMPLE));
    await service.onModuleInit();
    expect((await service.active()).map((a) => a.slug)).toEqual(['beispiel-app']);
  });

  it('ready() spiegelt höchstens einmal je Prozess', async () => {
    const service = serviceFor({ 'apps/alpha.yaml': appManifestText('alpha') });
    const spy = jest.spyOn(service, 'sync');
    await Promise.all([service.ready(), service.ready(), service.onModuleInit()]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
