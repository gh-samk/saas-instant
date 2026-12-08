import type { Response } from 'express';
import type { ManifestService } from '../manifest/manifest.service';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { AppMailIconController } from './app-mail-icon.controller';

const ICONS: Record<string, { mime: string; data: Buffer }> = {
  png: { mime: 'image/png', data: Buffer.from([1, 2, 3]) },
  svg: { mime: 'image/svg+xml', data: Buffer.from('<svg/>') },
};
const controller = new AppMailIconController({ icon: (slug: string) => ICONS[slug] } as unknown as ManifestService);

function response() {
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: string) => void (headers[k] = v),
    status: () => ({ end: jest.fn() }),
  } as unknown as Response;
  return { res, headers };
}

describe('Öffentliches Mail-Icon', () => {
  it('liefert ein PNG, einbettbar von fremden Herkünften', () => {
    const { res, headers } = response();
    controller.icon('png', res);
    expect(headers['Content-Type']).toBe('image/png');
    expect(headers['Cross-Origin-Resource-Policy']).toBe('cross-site');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });

  it('antwortet für SVG und unbekannte Apps mit 404', () => {
    for (const slug of ['svg', 'gibt-es-nicht']) {
      expect(() => controller.icon(slug, response().res)).toThrow(AppNotFoundError);
      try {
        controller.icon(slug, response().res);
      } catch (e) {
        expect((e as AppNotFoundError).getStatus()).toBe(404);
      }
    }
  });
});
