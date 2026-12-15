import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { guardedLookup, guardedRequest, organisationViaHttp } from './organisation-http';
import { ProbeAddressInvalidError } from './organisation.errors';
import { assertAllowedTarget, isForbiddenAddress } from './ssrf-guard';

const PUBLIC = async () => ['93.184.216.34'];
const resolving = (...addresses: string[]) => async () => addresses;

describe('Ziel der Vertragsprüfung (SSRF)', () => {
  it.each([
    '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '100.100.100.200',
    '0.0.0.0', '192.0.0.192', '::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'kein-ip',
  ])('lehnt %s ab', (address) => expect(isForbiddenAddress(address)).toBe(true));

  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:2800:220:1:248:1893:25c8:1946'])('lässt %s zu', (address) =>
    expect(isForbiddenAddress(address)).toBe(false),
  );

  it('prüft die AUFGELÖSTE Adresse, nicht den Namen, und jede davon', async () => {
    await expect(assertAllowedTarget('https://probe.example.com/x', PUBLIC)).resolves.toBeInstanceOf(URL);
    await expect(assertAllowedTarget('https://harmlos.example.com', resolving('10.0.0.5'))).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    await expect(assertAllowedTarget('https://harmlos.example.com', resolving('93.184.216.34', '169.254.169.254'))).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    await expect(assertAllowedTarget('https://harmlos.example.com', resolving())).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    await expect(assertAllowedTarget('https://nicht-aufloesbar.example', async () => Promise.reject(new Error('ENOTFOUND')))).rejects.toBeInstanceOf(ProbeAddressInvalidError);
  });

  it('lehnt Adressen als Zahl, Zugangsdaten und Klartext-http ab (im Betrieb)', async () => {
    const before = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      for (const url of ['https://169.254.169.254/', 'https://[::1]/', 'https://[fd00:ec2::254]/', 'https://u:p@probe.example.com', 'http://probe.example.com', 'ftp://probe.example.com', 'kein url']) {
        await expect(assertAllowedTarget(url, PUBLIC)).rejects.toBeInstanceOf(ProbeAddressInvalidError);
      }
    } finally {
      process.env['NODE_ENV'] = before;
    }
  });

  it('erlaubt localhost nur außerhalb des Betriebs', async () => {
    const before = process.env['NODE_ENV'];
    try {
      process.env['NODE_ENV'] = 'development';
      await expect(assertAllowedTarget('http://localhost:3000', PUBLIC)).resolves.toBeInstanceOf(URL);
      process.env['NODE_ENV'] = 'production';
      await expect(assertAllowedTarget('http://localhost:3000', PUBLIC)).rejects.toBeInstanceOf(ProbeAddressInvalidError);
      await expect(assertAllowedTarget('https://localhost', PUBLIC)).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    } finally {
      process.env['NODE_ENV'] = before;
    }
  });

  it('prüft beim Verbinden noch einmal: ein Name, der beim zweiten Auflösen privat wird, scheitert (DNS-Rebinding)', async () => {
    const before = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    let calls = 0;
    // Erste Auflösung (die Prüfung vorab) öffentlich, zweite (beim Verbinden) die Metadaten-Adresse.
    const rebinding = async () => (++calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '169.254.169.254', family: 4 }]);
    try {
      await assertAllowedTarget('https://rebind.example/x', async () => (await rebinding()).map((a) => a.address));
      expect(await guardedRequest({ method: 'GET', url: 'https://rebind.example/x', token: 't', guarded: true }, rebinding)).toEqual({ ok: false, error: 'unreachable' });
      expect(calls).toBe(2);
    } finally {
      process.env['NODE_ENV'] = before;
    }
  });

  it('liefert dem lookup-Hook bei all ein Array, sonst die Einzeladresse', async () => {
    const resolver = async () => [{ address: '93.184.216.34', family: 4 }];
    const all = await new Promise((resolve) => guardedLookup('x.example', { all: true }, (e, a) => resolve([e, a]), false, resolver));
    expect(all).toEqual([null, [{ address: '93.184.216.34', family: 4 }]]);
    const one = await new Promise((resolve) => guardedLookup('x.example', {}, (e, a, f) => resolve([e, a, f]), false, resolver));
    expect(one).toEqual([null, '93.184.216.34', 4]);
  });
});

describe('Verbindung mit echter Namensauflösung', () => {
  it('erreicht localhost im Testmodus mit Guard und liefert 200', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"ok":true}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const before = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'test';
    try {
      const port = (server.address() as AddressInfo).port;
      expect(await organisationViaHttp({ method: 'GET', url: `http://localhost:${port}/x`, token: 't', guarded: true })).toMatchObject({ ok: true, status: 200, body: { ok: true } });
    } finally {
      process.env['NODE_ENV'] = before;
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe('Abweisung durch die Instanz', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(request.url === '/forbidden' ? 403 : 401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ secret: 'darf-nicht-weitergegeben-werden' }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  it.each([true, false])('verwirft den Körper bei 401 und 403 (geschützt: %s)', async (guarded) => {
    const r401 = await organisationViaHttp({ method: 'GET', url: `${base}/x`, token: 't', guarded });
    const r403 = await organisationViaHttp({ method: 'GET', url: `${base}/forbidden`, token: 't', guarded });
    expect(r401).toEqual({ ok: false, error: 'rejected', status: 401 });
    expect(r403).toEqual({ ok: false, error: 'rejected', status: 403 });
  });
});

describe('Gesamtfrist der geschützten Anfrage', () => {
  it('bricht eine Antwort ab, die nie endet (Leerlauf-Timeout allein reichte nicht)', async () => {
    let timer: NodeJS.Timeout | undefined;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      // Alle 20 ms ein Byte: nie zehn Sekunden Stille, aber auch nie ein Ende.
      timer = setInterval(() => response.write(' '), 20);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const before = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'test';
    try {
      const started = Date.now();
      const result = await guardedRequest({ method: 'GET', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`, token: 't', guarded: true }, undefined, 300);
      expect(result).toEqual({ ok: false, error: 'timeout' });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      process.env['NODE_ENV'] = before;
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
