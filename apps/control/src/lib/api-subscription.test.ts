import { afterEach, describe, expect, it, vi } from 'vitest';
import { changeCompanyStatus, createCompany, updateCompany } from './api';

/**
 * UI 2.0: Status, Preisstufe, Rhythmus und Instanzstart stehen am Abo. Bis die
 * Oberfläche je App wählt, reicht `api.ts` diese Änderungen an das erste Abo
 * weiter (oder legt es an) — die Karten und Dialoge bleiben unverändert.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const SUBSCRIPTION = {
  id: 's1',
  companyId: 'o1',
  appId: 'a1',
  appSlug: 'app',
  appName: 'App',
  phase: 'inquiry',
  startedAt: null,
  trialEndsAt: null,
  priceTier: null,
  paymentInterval: null,
  customAmountSet: false,
  lastPhaseChangeAt: null,
  endedAt: null,
  awaitingApproval: false,
  instanceStatus: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** Antwortet auf die Pfade, die `api.ts` anfragt, und merkt sich jeden Aufruf. */
function server(subscriptions: unknown[]) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const company = () => ({ id: 'o1', name: 'Verein', status: 'trial', subscriptions });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      if (path.includes('/api/auth/csrf')) {
        return new Response(JSON.stringify({ csrfToken: 'abc' }), { status: 200 });
      }
      calls.push({ method, path, body });
      if (path.endsWith('/subscriptions') && method === 'GET') {
        return new Response(JSON.stringify(subscriptions), { status: 200 });
      }
      if (path.endsWith('/subscriptions') && method === 'POST') {
        subscriptions.push(SUBSCRIPTION);
        return new Response(JSON.stringify(SUBSCRIPTION), { status: 201 });
      }
      if (path.includes('/api/subscriptions/')) {
        return new Response(JSON.stringify({ ...SUBSCRIPTION, intakeLink: null }), { status: 200 });
      }
      return new Response(JSON.stringify(company()), { status: method === 'POST' ? 201 : 200 });
    }),
  );
  return calls;
}

describe('Status und Preis gehen an das Abo', () => {
  it('wechselt die Phase des ersten Abos statt eines Organisationsstatus', async () => {
    const calls = server([SUBSCRIPTION]);
    await changeCompanyStatus('o1', 'trial');
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
      path: '/api/subscriptions/s1',
      body: { phase: 'trial' },
    });
    expect(calls.some((c) => c.path.endsWith('/status'))).toBe(false);
  });

  it('legt das Abo an, wenn die Organisation noch keins hat', async () => {
    const calls = server([]);
    await changeCompanyStatus('o1', 'trial');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(
      expect.arrayContaining(['POST /api/companies/o1/subscriptions', 'PATCH /api/subscriptions/s1']),
    );
  });

  it('teilt eine Änderung in Organisationsfelder und Abofelder', async () => {
    const calls = server([SUBSCRIPTION]);
    const result = await updateCompany('o1', {
      city: 'Kassel',
      priceTier: 'stufe1',
      paymentInterval: 'yearly',
      instanceStartDate: '2026-03-01',
    });
    expect(calls.find((c) => c.path === '/api/companies/o1' && c.method === 'PATCH')?.body).toEqual({
      city: 'Kassel',
    });
    expect(calls.find((c) => c.path === '/api/subscriptions/s1')?.body).toEqual({
      priceTier: 'stufe1',
      paymentInterval: 'yearly',
      startedAt: '2026-03-01',
    });
    // Die alten Felder der Oberfläche kommen aus dem ersten Abo zurück.
    expect(result).toMatchObject({ priceTier: null, paymentInterval: null, instanceStartDate: null });
  });

  it('schickt nur Abofelder nicht an die Organisation', async () => {
    const calls = server([SUBSCRIPTION]);
    await updateCompany('o1', { priceTier: 'stufe1' });
    expect(calls.some((c) => c.path === '/api/companies/o1' && c.method === 'PATCH')).toBe(false);
  });

  it('legt die Organisation ohne Abofelder an und das Abo erst bei Bedarf', async () => {
    const calls = server([SUBSCRIPTION]);
    await createCompany({ name: 'Verein', priceTier: 'stufe1' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/companies', body: { name: 'Verein' } });
    expect(calls.some((c) => c.path === '/api/subscriptions/s1')).toBe(true);
  });
});
