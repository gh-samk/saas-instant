import type { ManifestService } from '../manifest/manifest.service';
import type { PrismaService } from '../prisma/prisma.service';
import { InstallationService } from './installation.service';

interface Row {
  id: string;
  name: string;
}

function build(name: string, initial?: Row) {
  let row: Row | null = initial ?? null;
  const updates: Partial<Row>[] = [];
  const prisma = {
    installation: {
      createMany: async ({ data }: { data: Row[] }) => {
        if (!row) row = { ...data[0] };
        return { count: 1 };
      },
      findUnique: async () => row,
      update: async ({ data }: { data: Partial<Row> }) => {
        updates.push(data);
        row = { ...row!, ...data };
        return row;
      },
    },
  } as unknown as PrismaService;
  const manifest = { displayName: name } as unknown as ManifestService;
  return { service: new InstallationService(prisma, manifest), row: () => row, updates };
}

describe('InstallationService', () => {
  it('Erststart schreibt den Namen der Verwaltung, ohne Slug und ohne Sperre auf eine Software', async () => {
    const t = build('Meine Verwaltung');
    await t.service.onApplicationBootstrap();
    expect(t.row()).toEqual({ id: 'singleton', name: 'Meine Verwaltung' });
  });

  it('Namensänderung wird nachgetragen, gleicher Name schreibt nichts', async () => {
    const t = build('Neuer Name', { id: 'singleton', name: 'Alter Name' });
    await t.service.register();
    expect(t.updates).toEqual([{ name: 'Neuer Name' }]);
    await t.service.register();
    expect(t.updates).toHaveLength(1);
  });

  it('wirft, wenn die Zeile nach dem Anlegen nicht lesbar ist', async () => {
    const prisma = {
      installation: { createMany: async () => ({ count: 0 }), findUnique: async () => null },
    } as unknown as PrismaService;
    const service = new InstallationService(prisma, { displayName: 'X' } as unknown as ManifestService);
    await expect(service.register()).rejects.toThrow(/Installation konnte nicht gelesen werden/);
  });
});
