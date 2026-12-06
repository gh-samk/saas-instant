import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { getViaHttp } from './metrics-fetch.service';
import { getSetupStatusViaHttp } from './setup-status';

/** Der Lesetoken der Kennzahlen darf nie einer Weiterleitung folgen (sonst ginge er an ein fremdes Ziel). */
describe('Abrufe bei Instanzen folgen keiner Weiterleitung', () => {
  async function withRedirect<T>(run: (url: string, targetHits: () => number) => Promise<T>): Promise<T> {
    let hits = 0;
    const target = createServer((_req, res) => {
      hits += 1;
      res.end('{}');
    });
    await new Promise<void>((done) => target.listen(0, '127.0.0.1', done));
    const targetPort = (target.address() as AddressInfo).port;
    const origin = createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', `http://127.0.0.1:${targetPort}/ziel`);
      res.end();
    });
    await new Promise<void>((done) => origin.listen(0, '127.0.0.1', done));
    try {
      return await run(`http://127.0.0.1:${(origin.address() as AddressInfo).port}/m`, () => hits);
    } finally {
      await Promise.all([origin, target].map((s) => new Promise<void>((done) => s.close(() => done()))));
    }
  }

  it('Kennzahlen: Fehlschlag, das Ziel erhält nichts', async () => {
    await withRedirect(async (url, hits) => {
      expect((await getViaHttp(url, 'geheim', 2_000)).ok).toBe(false);
      expect(hits()).toBe(0);
    });
  });

  it('Einrichtungsstand: unbekannt, das Ziel erhält nichts', async () => {
    await withRedirect(async (url, hits) => {
      expect(await getSetupStatusViaHttp(url, 2_000)).toBe('unknown');
      expect(hits()).toBe(0);
    });
  });
});
