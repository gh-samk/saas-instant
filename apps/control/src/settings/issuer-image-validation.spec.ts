import { IssuerProfileService, LogoInvalidError } from './issuer-profile.service';

/** Prüfungen von `setLogo` vor jedem Datenbankzugriff (Typ, Größe, Icon-Maße). */

const user = { id: 'u1', username: 'admin' };
const source = { ip: '127.0.0.1', userAgent: 'test' };

function png(w: number, h: number, extra = 0): Buffer {
  const b = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function service() {
  const update = jest.fn(async () => undefined);
  const prisma = {
    issuerProfile: { findUnique: async () => ({ id: 'singleton' }), update },
    $transaction: async (fn: (tx: unknown) => Promise<void>) =>
      fn({ issuerProfile: { update } }),
  };
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new IssuerProfileService(prisma as never, audit as never, {} as never);
  jest.spyOn(svc, 'getResponse').mockResolvedValue({} as never);
  return { svc, update };
}

describe('setLogo: Bildprüfung', () => {
  it('Icon: nicht quadratisch wird abgewiesen, nichts gespeichert', async () => {
    const { svc, update } = service();
    await expect(svc.setLogo(png(400, 100), 'image/png', user, source, 'icon')).rejects.toBeInstanceOf(
      LogoInvalidError,
    );
    await expect(svc.setLogo(png(400, 100), 'image/png', user, source, 'iconDark')).rejects.toThrow(
      /quadratisch/,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('Icon: unter 32 px, beschädigt, falscher Typ und zu groß werden abgewiesen', async () => {
    const { svc, update } = service();
    await expect(svc.setLogo(png(16, 16), 'image/png', user, source, 'icon')).rejects.toThrow(/32/);
    await expect(
      svc.setLogo(png(64, 64).subarray(0, 20), 'image/png', user, source, 'icon'),
    ).rejects.toThrow(/nicht lesbar/);
    await expect(svc.setLogo(Buffer.from('GIF89a....'), 'image/gif', user, source, 'icon')).rejects.toThrow(
      /PNG oder JPEG/,
    );
    await expect(
      svc.setLogo(png(64, 64, 512 * 1024), 'image/png', user, source, 'icon'),
    ).rejects.toThrow(/höchstens 512 KB/);
    expect(update).not.toHaveBeenCalled();
  });

  it('Icon: quadratisch (auch 10 % daneben) wird in die Spalten des Icons geschrieben', async () => {
    const { svc, update } = service();
    await svc.setLogo(png(110, 100), 'image/png', user, source, 'iconDark');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ iconDarkMime: 'image/png', iconDarkSha256: expect.any(String) }),
      }),
    );
  });

  it('Logo (hell und dunkel) darf beliebig breit sein', async () => {
    const { svc, update } = service();
    await svc.setLogo(png(800, 100), 'image/png', user, source, 'logoDark');
    await svc.setLogo(png(800, 100), 'image/png', user, source);
    expect(update).toHaveBeenCalledTimes(2);
  });
});
