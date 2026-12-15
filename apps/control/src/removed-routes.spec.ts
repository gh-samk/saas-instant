import 'reflect-metadata';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PATH_METADATA } from '@nestjs/common/constants';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';

/**
 * STUFE 5: Aufnahmeformular, Newsletter, Einwilligungen und die Rundmail-Vorlagen sind entfernt. Dieser Test bootet ALLE
 * Controller der Anwendung (Abhängigkeiten als leere Attrappen: Geprüft wird nur das Routing) und fragt jede entfernte
 * Route an. Eine Antwort ungleich 404 hieße, dass noch etwas an der Adresse hängt.
 */

const SRC = __dirname;

function controllerFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return controllerFiles(path);
    return name.endsWith('.controller.ts') ? [path] : [];
  });
}

const REMOVED: [method: string, path: string][] = [
  ['GET', '/api/intake/abc'],
  ['POST', '/api/intake/abc'],
  ['POST', '/api/intake/abc/submit'],
  ['POST', '/api/consent/subscription'],
  ['GET', '/api/consent/confirmation/abc'],
  ['POST', '/api/consent/confirmation/abc'],
  ['GET', '/api/consent/unsubscribe/abc'],
  ['POST', '/api/consent/unsubscribe/abc'],
  ['POST', '/api/consent/block'],
  ['GET', '/api/companies/c1/intake-access'],
  ['POST', '/api/companies/c1/intake-link/send'],
  ['POST', '/api/companies/c1/intake-link/reveal'],
  ['GET', '/api/broadcast/templates'],
  ['POST', '/api/broadcast/templates'],
  ['GET', '/api/broadcast/templates/t1'],
  ['POST', '/api/broadcast/templates/t1/send'],
  ['POST', '/api/broadcast/templates/t1/test-send'],
  ['GET', '/api/broadcast/templates/t1/progress'],
  ['GET', '/api/broadcast/recipients'],
  ['GET', '/api/broadcast/blocklist'],
  ['GET', '/api/broadcast/counters'],
  ['GET', '/api/broadcast/evidence'],
  ['POST', '/api/broadcast/queue/run'],
];

describe('Entfernte Routen antworten mit 404', () => {
  let app: INestApplication;
  let port: number;

  beforeAll(async () => {
    const controllers = controllerFiles(SRC)
      .flatMap((file) => Object.values(require(file) as Record<string, unknown>))
      .filter((value): value is new (...args: never[]) => unknown => typeof value === 'function' && Reflect.hasMetadata(PATH_METADATA, value));
    const moduleRef = await Test.createTestingModule({ controllers })
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication();
    app.useLogger(false);
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  const call = async (method: string, path: string): Promise<number> =>
    (await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })).status;

  it.each(REMOVED)('%s %s', async (method, path) => {
    expect(await call(method, path)).toBe(404);
  });

  it('kein Controller trägt in Klassen- oder Routenpfad „consent", „intake" oder „newsletter"', () => {
    const paths = controllerFiles(SRC)
      .flatMap((file) => Object.values(require(file) as Record<string, unknown>))
      .filter((value): value is new (...args: never[]) => unknown => typeof value === 'function' && Reflect.hasMetadata(PATH_METADATA, value))
      .flatMap((controller) => {
        const prototype = controller.prototype as Record<string, unknown>;
        const own = [String(Reflect.getMetadata(PATH_METADATA, controller))];
        const routes = Object.getOwnPropertyNames(prototype)
          .filter((name) => name !== 'constructor' && typeof prototype[name] === 'function')
          .map((name) => Reflect.getMetadata(PATH_METADATA, prototype[name] as object) as unknown)
          .filter((path) => path !== undefined)
          .map(String);
        return [...own, ...routes].map((path) => `${controller.name}: ${path}`);
      });
    expect(paths.length).toBeGreaterThan(50);
    expect(paths.filter((path) => /consent|intake|newsletter/i.test(path))).toEqual([]);
  });

  it('Gegenprobe: eine bestehende öffentliche Route ist über dieselbe Anwendung erreichbar', async () => {
    expect(await call('GET', '/api/registration/confirm/abc')).not.toBe(404);
    expect(await call('POST', '/api/broadcast/notices/preview')).not.toBe(404);
  });
});
