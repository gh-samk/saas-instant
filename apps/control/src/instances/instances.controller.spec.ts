import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { REQUIRED_ROLE } from '../common/decorators/require-role.decorator';
import { SessionGuard } from '../common/guards/session.guard';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { ReleaseSourceError } from '../updates/instance-update.errors';
import { InstancesController } from './instances.controller';

describe('InstancesController.latestVersion', () => {
  const handler = InstancesController.prototype.latestVersion;

  it('antwortet nur mit der Version, ohne Repository-Daten', async () => {
    const releases = {
      check: jest.fn().mockResolvedValue({ versions: ['v1.1.0'], latest: 'v1.1.0', checkedAt: 'jetzt', repository: 'https://git.example/x.git' }),
    };
    const controller = new InstancesController({} as never, releases as never);
    await expect(controller.latestVersion('termind')).resolves.toEqual({ latest: 'v1.1.0' });
    expect(releases.check).toHaveBeenCalledWith('termind');
  });

  it('reicht den Fehler der Abfrage weiter (der Dialog fällt dann zurück)', async () => {
    const controller = new InstancesController({} as never, { check: jest.fn().mockRejectedValue(new Error('404')) } as never);
    await expect(controller.latestVersion('unbekannt')).rejects.toThrow('404');
  });

  it('meldet unbekannte App als 404 und nicht abrufbare Quelle als 502', async () => {
    const missing = new InstancesController({} as never, { check: jest.fn().mockRejectedValue(new AppNotFoundError('x')) } as never);
    await expect(missing.latestVersion('x')).rejects.toMatchObject({ status: 404 });
    const broken = new InstancesController({} as never, { check: jest.fn().mockRejectedValue(new ReleaseSourceError('nicht abrufbar')) } as never);
    await expect(broken.latestVersion('x')).rejects.toMatchObject({ status: 502 });
  });

  it('ist ein POST mit 20 Anfragen pro Minute', () => {
    expect(Reflect.getMetadata('method', handler)).toBe(1);
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(20);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });

  it('verlangt eine Sitzung, aber keine Admin-Rolle (staff darf, wie beim Anlegen)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, InstancesController)).toContain(SessionGuard);
    expect(Reflect.getMetadata(REQUIRED_ROLE, handler)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRED_ROLE, InstancesController)).toBeUndefined();
  });
});
