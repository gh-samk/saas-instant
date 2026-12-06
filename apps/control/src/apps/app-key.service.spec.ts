import { AppKeyService } from './app-key.service';

describe('AppKeyService.rotate', () => {
  function build(findMany: jest.Mock) {
    const tx = { app: { update: jest.fn().mockResolvedValue({}) } };
    const prisma = {
      app: { findFirst: jest.fn().mockResolvedValue({ id: 'a1' }), findMany },
      $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<void>) => fn(tx)),
    };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    return new AppKeyService(prisma as never, audit as never, {} as never);
  }

  it('liefert den Schlüssel, auch wenn das Nachladen des Registers scheitert', async () => {
    const service = build(jest.fn().mockRejectedValue(new Error('db weg')));
    const logged = jest.spyOn((service as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation();

    const result = await service.rotate('soziolog', { userId: null, name: 'x' }, {} as never);

    expect(result.key).toEqual(expect.any(String));
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0])).not.toContain(result.key);
  });

  it('liefert den Schlüssel auch im Normalfall', async () => {
    const service = build(jest.fn().mockResolvedValue([]));
    const result = await service.rotate('soziolog', { userId: null, name: 'x' }, {} as never);
    expect(result.slug).toBe('soziolog');
  });
});
