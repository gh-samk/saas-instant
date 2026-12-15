import { ConfigService } from '@nestjs/config';
import { documentFromFlat, flatFromDocument, type Flat, type OrganisationDocument } from '@saas-instant/shared';
import { AuditService } from '../audit/audit.service';
import { InstanceContractService } from '../instances/instance-contract.service';
import type { ManifestService } from '../manifest/manifest.service';
import { PROVISIONING_PRESET } from '../manifest/sections/provisioning';
import { disconnect, ensureApp, prisma } from '../test-support/company-provisioning';
import { ContractCheckService } from './contract-check.service';
import { ContractNotDeclaredError, ProbeAddressInvalidError } from './organisation.errors';
import type { OrganisationHttp, OrganisationResponse } from './organisation-http';
import { CONTRACT_CHECK_SUBJECT, SIGNATURE_HEADER, signatureHeader } from './organisation-signature';

jest.setTimeout(30_000);

/** Namensauflösung der Tests: kein echter DNS-Zugriff; `intern.example` zeigt auf ein privates Netz. */
const publicResolver = async (host: string) => (host === 'intern.example' ? ['10.0.0.5'] : ['93.184.216.34']);

const SLUG = 'vertrag-app';
const OLD = 'vertrag-app-alt';
const KEY = 'schluessel-der-probe-instanz-lang-genug';
const ACTOR = { userId: null, name: 'sam' };
const SOURCE = { ip: '203.0.113.9', userAgent: 'Jest' };
const manifest = {
  app: (slug: string) => ({ provisioning: { ...PROVISIONING_PRESET, contract: slug === OLD ? 1 : 2 } }),
} as unknown as ManifestService;

interface Probe {
  stored: OrganisationDocument | null;
  sign: boolean | 'wrong-key' | 'wrong-nonce';
  reject: boolean;
  puts: number;
  /** Die App liefert beim GET einen ETag. */
  etag: boolean | 'falsch';
  /** Wie die App `If-Match` beachtet: richtig, nie 412 oder nie 428. */
  conditional: 'ok' | 'no412' | 'no428';
  revision: number;
  /** Schreibzugriffe, die ohne bzw. mit veraltetem `If-Match` angenommen wurden (eine konforme App hat 0). */
  laxWrites: number;
  /** Alle `PUT`-Anfragen, auch abgewiesene. */
  putRequests: number;
}

function probe(over: Partial<Probe> = {}) {
  const state: Probe = { stored: null, sign: true, reject: false, puts: 0, etag: true, conditional: 'ok', revision: 1, laxWrites: 0, putRequests: 0, ...over };
  const http: OrganisationHttp = async (request): Promise<OrganisationResponse> => {
    if (state.reject) return { ok: false, error: 'rejected', status: 401 };
    if (request.method === 'GET') {
      return state.stored === null
        ? { ok: true, status: 404, body: null, headers: {} }
        : { ok: true, status: 200, body: state.stored, headers: state.etag === false ? {} : { etag: state.etag === 'falsch' ? 'W/"7"' : `"r${state.revision}"` } };
    }
    state.putRequests += 1;
    const match = request.headers?.['If-Match'];
    const current = `"r${state.revision}"`;
    const accepted = match === undefined ? state.conditional === 'no428' : match === '*' ? state.stored === null : match === current || state.conditional === 'no412';
    if (!accepted) return match === undefined ? { ok: true, status: 428, body: null, headers: {} } : { ok: true, status: 412, body: null, headers: {} };
    if (match === undefined || (match !== '*' && match !== current)) state.laxWrites += 1;
    state.revision += 1;
    state.puts += 1;
    // Wie eine konforme App: Maske und Mandatsreferenz gleich, dann bleibt die lokale volle IBAN.
    const before = state.stored as (OrganisationDocument & { payment?: Record<string, unknown> }) | null;
    const incoming = request.body as OrganisationDocument & { payment?: Record<string, unknown> };
    const keepIban = before?.payment?.['iban'] !== undefined && before.payment['ibanMasked'] === incoming.payment?.['ibanMasked'] &&
      JSON.stringify((before.payment['mandate'] as { reference?: unknown } | undefined)?.reference) === JSON.stringify((incoming.payment?.['mandate'] as { reference?: unknown } | undefined)?.reference);
    state.stored = keepIban ? ({ ...incoming, payment: { ...incoming.payment, iban: before!.payment!['iban'] } } as unknown as OrganisationDocument) : incoming;
    const nonce = request.headers?.['X-Contract-Check'] ?? '';
    const headers: Record<string, string> = {};
    if (state.sign === true) headers[SIGNATURE_HEADER] = signatureHeader(KEY, CONTRACT_CHECK_SUBJECT, Date.now(), nonce);
    if (state.sign === 'wrong-key') headers[SIGNATURE_HEADER] = signatureHeader('falscher-schluessel-falscher-schluessel', CONTRACT_CHECK_SUBJECT, Date.now(), nonce);
    if (state.sign === 'wrong-nonce') headers[SIGNATURE_HEADER] = signatureHeader(KEY, CONTRACT_CHECK_SUBJECT, Date.now(), 'andere-nonce-1234');
    return { ok: true, status: 200, body: state.stored, headers };
  };
  const service = new ContractCheckService(
    prisma,
    new AuditService(prisma),
    new InstanceContractService(new ConfigService({}), manifest),
    http,
    undefined,
    publicResolver,
  );
  const run = (url = 'https://probe.example.com') => service.check(SLUG, { url, token: 'probe-token-1234', signingKey: KEY }, ACTOR, SOURCE);
  return { state, run };
}

const passed = () => prisma.app.findUniqueOrThrow({ where: { slug: SLUG } });

beforeAll(async () => {
  await ensureApp(SLUG);
  await ensureApp(OLD);
});

afterAll(async () => {
  await prisma.app.updateMany({ where: { slug: { in: [SLUG, OLD] } }, data: { contractCheckPassed: null, contractCheckedAt: null } });
  await disconnect();
});

describe('Vertrag prüfen', () => {
  it('besteht gegen eine Probe-Instanz, die liest, schreibt, dem Schema folgt und die Antwort signiert, und speichert das Ergebnis', async () => {
    const { run, state } = probe();
    const result = await run();
    expect(result.passed).toBe(true);
    expect(result.checks.map((c) => c.check)).toEqual(['read', 'schema', 'conditional', 'write', 'signature']);
    expect(state.puts).toBe(1);
    const app = await passed();
    expect(app.contractCheckPassed).toBe(true);
    expect(app.contractCheckedAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { objectId: app.id, action: 'app.contract_checked' } })).toBeGreaterThan(0);
  });

  it('schreibt zurück, was die Probe-Instanz hat, statt Probedaten darüberzulegen', async () => {
    const existing = documentFromFlat({ 'contact.email': 'echt@example.com', 'organisation.name': 'Echt' } as Flat, { changedBy: null, changedAt: null, otherApps: [] });
    const { run, state } = probe({ stored: existing });
    expect((await run()).passed).toBe(true);
    expect(flatFromDocument(state.stored)['organisation.name']).toBe('Echt');
  });

  it.each([
    ['die Signatur fehlt', { sign: false as const }, 'signature'],
    ['der Schlüssel falsch ist', { sign: 'wrong-key' as const }, 'signature'],
    ['die Nonce nicht die gesendete ist', { sign: 'wrong-nonce' as const }, 'signature'],
    ['das Token abgelehnt wird', { reject: true }, 'read'],
  ])('besteht nicht, wenn %s, und nennt, was fehlt', async (_label, over, failing) => {
    const { run } = probe(over);
    const result = await run();
    expect(result.passed).toBe(false);
    expect(result.checks.find((c) => c.check === failing)?.ok).toBe(false);
    expect((await passed()).contractCheckPassed).toBe(false);
  });

  it.each([
    ['das GET keinen ETag liefert', { etag: false }, /ETag/],
    ['ein veraltetes If-Match nicht mit 412 abgewiesen wird', { conditional: 'no412' as const }, /412/],
    ['ein fehlendes If-Match nicht mit 428 abgewiesen wird', { conditional: 'no428' as const }, /428/],
  ])('besteht nicht, wenn %s, und führt den Schreibtest nicht aus', async (_label, over, detail) => {
    const stored = documentFromFlat({ 'contact.email': 'echt@example.com', 'organisation.name': 'Echt' } as Flat, { changedBy: { name: 'Lena', role: 'owner' }, changedAt: '2026-12-01T10:00:00.000Z', otherApps: [] });
    const { run, state } = probe({ ...over, stored });
    const result = await run();
    const item = result.checks.find((c) => c.check === 'conditional');
    expect(item?.ok).toBe(false);
    expect(item?.detail).toMatch(detail);
    expect(result.checks.find((c) => c.check === 'write')?.detail).toMatch(/Nicht geprüft/);
    expect(result.passed).toBe(false);
    // Der Datensatz bleibt, wie er war: höchstens die unveränderte Probe, nie der Schreibtest.
    expect(state.stored).toEqual(stored);
    expect(state.laxWrites).toBeLessThanOrEqual(1);
  });

  it('schreibt bei einer App ohne ETag (oder in falscher Form) keinen einzigen PUT', async () => {
    const stored = documentFromFlat({ 'contact.email': 'echt@example.com' } as Flat, { changedBy: null, changedAt: null, otherApps: [] });
    for (const etag of [false, 'falsch' as const]) {
      const { run, state } = probe({ stored, etag: etag as never });
      const result = await run();
      expect(state.putRequests).toBe(0);
      expect(result.checks.find((c) => c.check === 'conditional')).toMatchObject({ ok: false, detail: expect.stringMatching(/kein ETag/) });
      expect(result.checks.find((c) => c.check === 'write')?.detail).toMatch(/Nicht geprüft/);
      expect(result.checks.find((c) => c.check === 'signature')?.detail).toMatch(/Nicht geprüft/);
      expect(result.passed).toBe(false);
    }
  });

  it('lässt bei einer konformen App Meta, Gläubigerdaten, IBAN-Maske und die lokale IBAN unverändert', async () => {
    const stored = {
      ...documentFromFlat(
        { 'contact.email': 'echt@example.com', 'organisation.name': 'Echt', 'payment.iban': 'DE89370400440532013000', 'payment.mandate.reference': 'M-1' } as Flat,
        { changedBy: { name: 'Lena', role: 'owner' }, changedAt: '2026-12-01T10:00:00.000Z', otherApps: ['andere-app'] },
        { name: 'Verein e. V.', creditorId: 'DE98ZZZ09999999999', mandateText: 'Text {mandateReference}' } as never,
      ),
    } as OrganisationDocument & { payment: Record<string, unknown> };
    stored.payment['iban'] = 'DE89370400440532013000';
    const original = JSON.parse(JSON.stringify(stored)) as typeof stored;
    const { run, state } = probe({ stored });
    expect((await run()).passed).toBe(true);
    expect(state.laxWrites).toBe(0);
    expect(state.puts).toBe(1);
    expect(state.stored).toEqual(original);
  });

  it('prüft das Schema der gelesenen Antwort', async () => {
    const { run } = probe({ stored: { schemaVersion: 1, contact: {} } as unknown as OrganisationDocument });
    const result = await run();
    expect(result.checks.find((c) => c.check === 'schema')?.ok).toBe(false);
    expect(result.passed).toBe(false);
  });

  it('weist unbrauchbare Adressen, Apps mit Vertrag 1 und unbekannte Apps ab, ohne etwas zu speichern', async () => {
    const { run } = probe();
    await expect(run('http://probe.example.com')).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    await expect(run('https://nutzer:geheim@probe.example.com')).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    await expect(run('kein url')).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    const service = new ContractCheckService(prisma, new AuditService(prisma), new InstanceContractService(new ConfigService({}), manifest), async () => ({ ok: false, error: 'unreachable' }), undefined, publicResolver);
    await expect(service.check(OLD, { url: 'https://probe.example.com', token: 'probe-token-1234', signingKey: KEY }, ACTOR, SOURCE)).rejects.toBeInstanceOf(ContractNotDeclaredError);
    await expect(service.check('gibt-es-nicht', { url: 'https://probe.example.com', token: 'probe-token-1234', signingKey: KEY }, ACTOR, SOURCE)).rejects.toThrow();
  });

  it('ruft keine Adresse auf, die auf ein internes Netz auflöst, und speichert nichts', async () => {
    const { run, state } = probe();
    await prisma.app.update({ where: { slug: SLUG }, data: { contractCheckPassed: null, contractCheckedAt: null } });
    await expect(run('https://intern.example')).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    await expect(run('https://169.254.169.254')).rejects.toBeInstanceOf(ProbeAddressInvalidError);
    expect(state.puts).toBe(0);
    expect((await passed()).contractCheckPassed).toBeNull();
  });
});
