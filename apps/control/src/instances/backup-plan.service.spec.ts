import type { ManifestService } from '../manifest/manifest.service';
import { BackupPlanService } from './backup-plan.service';

const backupOf = (db: string) => ({
  dbServiceName: 'db',
  dbName: db,
  dbUser: 'app',
  uploadsService: 'app',
  uploadsPath: '/app/uploads',
  composeProjectPattern: 'proj-{applicationId}',
});

describe('Sicherungsplan — je App der Abschnitt der App', () => {
  it('nimmt für jede Instanz die Sicherungsangaben IHRER App; Apps ohne Abschnitt fehlen im Plan', async () => {
    const apps: Record<string, { provisioning: { backup: unknown } }> = {
      alt: { provisioning: { backup: backupOf('alt_db') } },
      buch: { provisioning: { backup: backupOf('buch_db') } },
      stumm: { provisioning: { backup: null } },
    };
    const manifest = { app: (slug: string) => apps[slug], provisioning: apps['alt'].provisioning } as unknown as ManifestService;
    const row = (subdomain: string, slug: string) => ({
      subdomain,
      providerRef: `ref-${subdomain}`,
      subscription: { app: { slug } },
    });
    const prisma = {
      instance: {
        findMany: jest.fn().mockResolvedValue([row('a', 'alt'), row('b', 'buch'), row('c', 'stumm')]),
      },
    };
    const plan = await new BackupPlanService(prisma as never, manifest, { isActive: () => false } as never).plan();

    expect(plan.map((p) => p.subdomain)).toEqual(['a', 'b']);
    expect(JSON.stringify(plan[0])).toContain('alt_db');
    expect(JSON.stringify(plan[1])).toContain('buch_db');
    expect(JSON.stringify(plan)).not.toContain('"c"');
  });
});
