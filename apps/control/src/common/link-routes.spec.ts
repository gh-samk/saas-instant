import { PATH_METADATA } from '@nestjs/common/constants';
import { RegistrationPublicController } from '../registration/registration-public.controller';
import { maskUrl } from './log-masking';

/**
 * Links aus Mails und Formularen muessen auf REGISTRIERTE Routen zeigen und
 * dort vom Log maskiert werden. Ein alter Pfad liefert 404 und legt den Token
 * unmaskiert ins Log.
 */
function routes(controller: new (...a: never[]) => unknown): string[] {
  const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string;
  return Object.getOwnPropertyNames(controller.prototype)
    .map((n) => Reflect.getMetadata(PATH_METADATA, controller.prototype[n]))
    .filter((p): p is string => typeof p === 'string')
    .map((p) => `/api/${prefix}/${p}`.replace(/\/+$/, ''));
}

function matches(route: string, url: string): boolean {
  const re = new RegExp(`^${route.replace(/:[^/]+/g, '[^/]+')}$`);
  return re.test(url);
}

describe('Links gegen registrierte Routen', () => {
  const registration = routes(RegistrationPublicController as never);

  it('der Bestätigungslink trifft eine Route und wird maskiert', () => {
    const path = '/api/registration/confirm/GEHEIM';
    expect(registration.some((r) => matches(r, path))).toBe(true);
    expect(maskUrl(path)).not.toContain('GEHEIM');
  });
});
