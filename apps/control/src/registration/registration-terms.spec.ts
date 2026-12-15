import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { RegistrationPublicController } from './registration-public.controller';
import { RegistrationService } from './registration.service';
import { PAID_TERMS, acceptedTerms } from './paid-terms';

/** Die öffentliche Bestätigungsseite: bei zahlender Buchung mit AGB- und AVV-Häkchen, ohne sie wird nicht bestätigt. */
describe('Bestätigungsseite (HTTP)', () => {
  let app: INestApplication;
  let base: string;
  let paid = true;
  const LINKS = [{ text: 'AGB', url: 'https://example.org/agb' }, { text: 'AVV', url: 'https://example.org/avv' }];
  const confirm = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [RegistrationPublicController],
      providers: [{ provide: RegistrationService, useValue: { paidTerms: async () => (paid ? { links: LINKS } : null), confirm } }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/registration/confirm/abc`;
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    paid = true;
    confirm.mockReset().mockResolvedValue({ kind: 'confirmed', booking: true });
  });

  const post = (body: string) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });

  it('zeigt bei zahlender Buchung beide Häkchen mit dem Wortlaut des Servers', async () => {
    const html = await (await fetch(base)).text();
    for (const term of PAID_TERMS) {
      expect(html).toContain(`name="${term.name}"`);
      expect(html).toContain(term.label);
    }
    for (const link of LINKS) expect(html).toContain(`href="${link.url}"`);
  });

  it('zeigt bei einer Testphase keine Häkchen', async () => {
    paid = false;
    expect(await (await fetch(base)).text()).not.toContain('type="checkbox"');
  });

  it('reicht die angenommenen Bedingungen an die Bestätigung weiter', async () => {
    const res = await post('terms=ja&dpa=ja');
    expect(res.status).toBe(200);
    expect(confirm).toHaveBeenCalledWith('abc', expect.anything(), PAID_TERMS.map((t) => t.label));
  });

  it('ohne Häkchen kommt 400, danach funktioniert derselbe Link mit Häkchen', async () => {
    confirm.mockResolvedValueOnce({ kind: 'terms_missing' });
    const first = await post('terms=ja');
    expect(first.status).toBe(400);
    expect(confirm).toHaveBeenLastCalledWith('abc', expect.anything(), null);
    const html = await first.text();
    expect(html).toContain('role="alert"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('action="/api/registration/confirm/abc"');

    const second = await post('terms=ja&dpa=ja');
    expect(second.status).toBe(200);
    expect(confirm).toHaveBeenLastCalledWith('abc', expect.anything(), PAID_TERMS.map((t) => t.label));
  });

  it('acceptedTerms: nur beide mit „ja"', () => {
    expect(acceptedTerms(undefined)).toBeNull();
    expect(acceptedTerms({ terms: 'ja', dpa: 'on' })).toBeNull();
    expect(acceptedTerms({ terms: 'ja', dpa: 'ja' })).toHaveLength(2);
  });
});
