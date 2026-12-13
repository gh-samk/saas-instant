import { IssuerProfileService, LogoInvalidError } from './issuer-profile.service';

/** Prüfungen von `setLogo` vor jedem Datenbankzugriff (Typ, Größe, Icon-Maße). */

const user = { id: 'u1', username: 'admin' };
const source = { ip: '127.0.0.1', userAgent: 'test' };

/** Vollständiges PNG: Signatur, IHDR, ein IDAT mit `extra` Bytes, IEND. */
function png(w: number, h: number, extra = 0): Buffer {
  const chunk = (type: string, len: number) => {
    const c = Buffer.alloc(12 + len);
    c.writeUInt32BE(len, 0);
    c.write(type, 4, 'latin1');
    return c;
  };
  const ihdr = chunk('IHDR', 13);
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdr,
    chunk('IDAT', extra),
    chunk('IEND', 0),
  ]);
}

/** JPEG mit `sofCount` SOF0-Markern, SOS und EOI. */
function jpeg(w: number, h: number, sofCount = 1, end = true): Buffer {
  const sof = Buffer.alloc(19);
  Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]).copy(sof);
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...Array<Buffer>(sofCount).fill(sof),
    Buffer.from([0xff, 0xda, 0x00, 0x02, 0x01]),
    ...(end ? [Buffer.from([0xff, 0xd9])] : []),
  ]);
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

  it('Bildmaße: PNG 4294967295², JPEG 65535² und Icons über 4096 px werden abgewiesen', async () => {
    const { svc, update } = service();
    for (const kind of ['logo', 'logoDark', 'icon', 'iconDark'] as const) {
      await expect(svc.setLogo(png(4294967295, 4294967295), 'image/png', user, source, kind)).rejects.toThrow(/Megapixel/);
      await expect(svc.setLogo(jpeg(65535, 65535), 'image/jpeg', user, source, kind)).rejects.toThrow(/Megapixel/);
    }
    await expect(svc.setLogo(png(4097, 4097), 'image/png', user, source, 'icon')).rejects.toThrow(/4096/);
    await expect(svc.setLogo(png(4096, 4096), 'image/png', user, source, 'icon')).resolves.toBeDefined();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('Icon: abgeschnittene Dateien mit intaktem Kopf und JPEG mit zwei SOF werden abgewiesen', async () => {
    const { svc, update } = service();
    const full = png(64, 64, 100);
    await expect(svc.setLogo(full.subarray(0, full.length - 12), 'image/png', user, source, 'icon')).rejects.toThrow(
      /nicht lesbar/,
    );
    await expect(svc.setLogo(jpeg(64, 64, 1, false), 'image/jpeg', user, source, 'iconDark')).rejects.toThrow(
      /nicht lesbar/,
    );
    await expect(svc.setLogo(jpeg(64, 64, 2), 'image/jpeg', user, source, 'icon')).rejects.toThrow(/nicht lesbar/);
    await expect(svc.setLogo(jpeg(64, 64), 'image/jpeg', user, source, 'icon')).resolves.toBeDefined();
    expect(update).toHaveBeenCalledTimes(1);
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
