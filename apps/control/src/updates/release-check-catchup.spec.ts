import type { InstanceContractService } from '../instances/instance-contract.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { VaultService } from '../vault/vault.service';
import { ReleaseCheckService } from './release-check.service';

const NOW = new Date('2026-12-17T10:00:00.000Z');

function build() {
  const findMany = jest.fn(async () => [{ slug: 'a' }, { slug: 'b' }]);
  const prisma = { app: { findMany } } as unknown as PrismaService;
  let unlocked: (() => void) | null = null;
  const vault = { onUnlocked: (callback: () => void) => (unlocked = callback) } as unknown as VaultService;
  const service = new ReleaseCheckService(prisma, {} as InstanceContractService, jest.fn(), vault);
  const check = jest.spyOn(service, 'check');
  return { service, findMany, check, unlock: () => unlocked?.() };
}

describe('ReleaseCheckService: verpasste Suche nachholen', () => {
  it('fragt nur Apps ab, deren letzte Suche fehlt oder über 24 Stunden zurückliegt', async () => {
    const { service, findMany, check } = build();
    check.mockResolvedValue({ versions: [], latest: null, checkedAt: NOW.toISOString() });

    await service.catchUp(NOW);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        active: true,
        OR: [{ latestVersionCheckedAt: null }, { latestVersionCheckedAt: { lt: new Date('2026-12-16T10:00:00.000Z') } }],
      },
      select: { slug: true },
    });
    expect(check.mock.calls.map(([slug]) => slug)).toEqual(['a', 'b']);
  });

  it('ein Fehler bei einer App stoppt die anderen nicht', async () => {
    const { service, check } = build();
    check.mockRejectedValueOnce(new Error('Netz weg')).mockResolvedValueOnce({ versions: [], latest: null, checkedAt: '' });

    await expect(service.catchUp(NOW)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('stößt die Suche beim Entsperren an; ein Fehler dabei bleibt im Protokoll', async () => {
    const { service, findMany, unlock } = build();
    service.onApplicationBootstrap();
    findMany.mockRejectedValueOnce(new Error('Datenbank weg'));

    expect(() => unlock()).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('ohne Tresor (Test, Einzelbetrieb) passiert beim Start nichts', () => {
    const service = new ReleaseCheckService({} as PrismaService, {} as InstanceContractService, jest.fn());
    expect(() => service.onApplicationBootstrap()).not.toThrow();
  });
});
