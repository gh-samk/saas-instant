import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { documentFromFlat, flatFromDocument, type Flat, type OrganisationDocument } from '@saas-instant/shared';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../crypto/crypto.service';
import { InstanceContractService } from '../instances/instance-contract.service';
import type { ManifestService } from '../manifest/manifest.service';
import { PROVISIONING_PRESET } from '../manifest/sections/provisioning';
import type { MailService } from '../mail/mail.service';
import {
  TEST_APP,
  cleanUp,
  createCompany,
  disconnect,
  ensureApp,
  newPrefix,
  notesFrom,
  prisma,
} from '../test-support/company-provisioning';
import { CompanyService } from '../companies/company.service';
import { ContactEmailService } from './contact-email.service';
import { ContactEmailTakenError } from './organisation.errors';
import { ContactDataDeleteBlockedError } from '../companies/company.errors';
import type { OrganisationHttp, OrganisationRequest, OrganisationResponse } from './organisation-http';
import { SIGNATURE_HEADER, signatureHeader } from './organisation-signature';
import { OrganisationSyncService, retryDelay } from './organisation-sync.service';
import { contractUnchecked } from '../tasks/sources/contract-unchecked.source';
import { unlockTestVault } from '../test-support/vault';
import { organisationStale } from '../tasks/sources/organisation-stale.source';

/**
 * Die Drehscheibe für die Organisationsdaten gegen eine ECHTE Datenbank, mit Attrappen der Instanzen (HTTP) und der Mail.
 */
jest.setTimeout(60_000);

const PREFIX = newPrefix('organisation');
const SECOND_APP = 'test-app-2';
const OLD_APP = 'test-app-old';
const IBAN = 'DE89370400440532013000';
const config = new ConfigService({
  CONTROL_APP_URL: 'https://verwaltung.example.com',
  CONTROL_INSTANCE_BASE_DOMAIN: 'example.com',
  // Kein Abgleich im Hintergrund: die Tests rufen `syncOne`/`processDue` selbst auf.
  CONTROL_ORGANISATION_IMMEDIATE: 'nein',
});
const crypto = new CryptoService({ get: () => 'test-schluessel-mindestens-32-zeichen-lang-x' } as never);
const audit = new AuditService(prisma);

const contractOf = (value: 1 | 2) => ({ provisioning: { ...PROVISIONING_PRESET, contract: value, organisationPath: '/api/organisation' } });
const manifest = {
  app: (slug: string) => (slug === OLD_APP ? contractOf(1) : contractOf(2)),
} as unknown as ManifestService;
const contract = new InstanceContractService(config, manifest);

/** Eine Instanz-Attrappe: hält den Datensatz, den sie dem `GET` liefert, und zählt Aufrufe. */
class FakeInstance {
  document: OrganisationDocument | null = null;
  puts: OrganisationDocument[] = [];
  gets = 0;
  fail: OrganisationResponse | null = null;
  /** Nur das Schreiben scheitert. */
  failPut = false;
  /** Die Verbindung wirft (unerwarteter Fehler im Abgleich). */
  crash = false;
  /** Stand des Datensatzes für ETag und `If-Match`; jede Änderung zählt hoch. */
  revision = 1;
  /** Läuft einmal vor dem nächsten `PUT`: die Kundin ändert etwas zwischen GET und PUT. */
  beforePut: (() => void | Promise<void>) | null = null;
  /** Wie oft ein `PUT` mit `412` abgewiesen wurde. */
  rejected = 0;
  /** Das GET liefert keinen ETag (Vertragsbruch). */
  noEtag = false;

  /** Die Instanz ändert ihre Daten selbst (Eingabe der Kundin). */
  edit(changes: Flat, changedAt: Date) {
    this.revision += 1;
    const flat = this.document === null ? {} : flatFromDocument(this.document);
    this.document = documentFromFlat({ ...flat, ...changes } as Flat, {
      changedBy: { name: 'Lena', role: 'owner' },
      changedAt: changedAt.toISOString(),
      otherApps: [],
    });
  }
}

const instancesBySubdomain = new Map<string, FakeInstance>();
const requests: OrganisationRequest[] = [];
const http: OrganisationHttp = async (request) => {
  requests.push(request);
  const fake = [...instancesBySubdomain].find(([subdomain]) => request.url.includes(subdomain))?.[1];
  if (fake === undefined) return { ok: false, error: 'unreachable' };
  if (fake.crash) throw new Error('Verbindung abgestürzt');
  if (fake.fail !== null) return fake.fail;
  if (request.method === 'GET') {
    fake.gets += 1;
    return fake.document === null ? { ok: true, status: 404, body: null, headers: {} } : { ok: true, status: 200, body: fake.document, headers: fake.noEtag ? {} : { etag: `"r${fake.revision}"` } };
  }
  if (fake.failPut) return { ok: false, error: 'timeout' };
  if (fake.beforePut !== null) {
    const change = fake.beforePut;
    fake.beforePut = null;
    await change();
  }
  const match = request.headers?.['If-Match'];
  if (match === undefined) return { ok: true, status: 428, body: null, headers: {} };
  if (match === '*' ? fake.document !== null : match !== `"r${fake.revision}"`) {
    fake.rejected += 1;
    return { ok: true, status: 412, body: null, headers: {} };
  }
  fake.revision += 1;
  fake.puts.push(request.body as OrganisationDocument);
  fake.document = request.body as OrganisationDocument;
  return { ok: true, status: 200, body: fake.document, headers: {} };
};

const mails = {
  confirmations: [] as { to: string; link: string }[],
  notes: [] as { to: string; kind: string }[],
  mandates: [] as { to: string; masked: string | null; appSlug: string }[],
};
const mail = {
  async sendContactChangeConfirmation(to: string, _name: string, link: string) {
    mails.confirmations.push({ to, link });
  },
  async sendMandateChangeNote(to: string, _name: string, masked: string | null, appSlug: string) {
    mails.mandates.push({ to, masked, appSlug });
  },
  async sendContactAddressNote(to: string, _new: string, _name: string, kind: string) {
    mails.notes.push({ to, kind });
  },
} as unknown as MailService;
const contactEmail = new ContactEmailService(prisma, audit, mail, config);
const sync = new OrganisationSyncService(prisma, audit, crypto, config, contract, contactEmail, http);

interface Setup {
  companyId: string;
  instanceId: string;
  signingKey: string;
  fake: FakeInstance;
}

async function appOf(slug: string, passed: boolean | null = true) {
  const app = await ensureApp(slug);
  await prisma.app.update({ where: { id: app.id }, data: { contractCheckPassed: passed } });
  return app;
}

/** Eine Instanz zu einem Abo der Organisation an der App `slug`. */
async function instanceFor(companyId: string, slug: string, status: 'active' | 'paused' | 'stopped' = 'active'): Promise<Setup> {
  const app = await ensureApp(slug);
  const subscription =
    (await prisma.subscription.findUnique({ where: { companyId_appId: { companyId, appId: app.id } }, select: { id: true } })) ??
    (await prisma.subscription.create({ data: { companyId, appId: app.id, phase: 'paying' }, select: { id: true } }));
  const subdomain = `org-${randomUUID().slice(0, 8)}`;
  const signingKey = randomUUID() + randomUUID();
  const instance = await prisma.instance.create({
    data: {
      subscriptionId: subscription.id,
      subdomain,
      status,
      providerRef: randomUUID(),
      environmentEncrypted: crypto.encrypt(JSON.stringify({ ORGANISATION_TOKEN: randomUUID(), ORGANISATION_SIGNING_KEY: signingKey })),
    },
  });
  const fake = new FakeInstance();
  instancesBySubdomain.set(subdomain, fake);
  return { companyId, instanceId: instance.id, signingKey, fake };
}

const company = (store: Parameters<typeof createCompany>[1] = {}) =>
  createCompany(PREFIX, { contactEmail: `${randomUUID().slice(0, 8)}@organisation.example`, ...store });
const row = (companyId: string) => prisma.company.findUniqueOrThrow({ where: { id: companyId } });
const syncRow = (instanceId: string) => prisma.organisationSync.findUnique({ where: { instanceId } });

beforeAll(async () => {
  await appOf(TEST_APP);
  await appOf(SECOND_APP);
  await appOf(OLD_APP, false);
});

beforeEach(async () => {
  requests.length = 0;
  mails.confirmations.length = 0;
  mails.notes.length = 0;
  mails.mandates.length = 0;
  await prisma.organisationSync.deleteMany();
  await prisma.organisationNotice.deleteMany();
});

afterAll(async () => {
  await cleanUp(PREFIX);
  await prisma.organisationSync.deleteMany();
  await prisma.organisationNotice.deleteMany();
  await disconnect();
});

describe('Meldung der Instanz (Signatur)', () => {
  it('nimmt eine gültige Meldung an, merkt den Abgleich vor und lehnt dieselbe Nonce als Wiederholung ab', async () => {
    const c = await company();
    const s = await instanceFor(c.id, TEST_APP);
    const header = signatureHeader(s.signingKey, s.instanceId);
    expect(await sync.noticeReceived(s.instanceId, header)).toBe(true);
    expect((await syncRow(s.instanceId))?.pullPending).toBe(true);
    expect(await sync.noticeReceived(s.instanceId, header)).toBe(false);
  });

  it('lehnt falschen Schlüssel, fremde Instanz, abgelaufenen Zeitstempel und fehlende Kopfzeile ab', async () => {
    const c = await company();
    const s = await instanceFor(c.id, TEST_APP);
    const other = await instanceFor((await company()).id, TEST_APP);
    expect(await sync.noticeReceived(s.instanceId, signatureHeader('falscher-schluessel-falscher-schluessel', s.instanceId))).toBe(false);
    // Eine für die andere Instanz gültige Meldung gilt hier nicht.
    expect(await sync.noticeReceived(s.instanceId, signatureHeader(other.signingKey, other.instanceId))).toBe(false);
    expect(await sync.noticeReceived(s.instanceId, signatureHeader(s.signingKey, s.instanceId, Date.now() - 10 * 60_000))).toBe(false);
    expect(await sync.noticeReceived(s.instanceId, undefined)).toBe(false);
    expect(await sync.noticeReceived(randomUUID(), signatureHeader(s.signingKey, s.instanceId))).toBe(false);
    expect(await syncRow(s.instanceId)).toBeNull();
    expect(SIGNATURE_HEADER).toBe('x-organisation-signature');
  });
});

describe('Abgleich auf Feldebene', () => {
  it('übernimmt eine Änderung der Instanz, verteilt sie an die andere Instanz und schreibt der Quelle nichts zurück', async () => {
    const c = await company({ contactPhone: null, status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    const b = await instanceFor(c.id, SECOND_APP);
    // Erster Abgleich: beide Instanzen sind leer und bekommen den Stand der Verwaltung.
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await sync.syncOne(b.instanceId)).toBe('ok');
    expect(a.fake.puts).toHaveLength(1);
    expect(b.fake.puts).toHaveLength(1);

    a.fake.edit({ 'contact.phone': '0761 123' }, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect((await row(c.id)).contactPhone).toBe('0761 123');
    // Quelle: gelesen, aber nichts zurückgeschrieben.
    expect(a.fake.puts).toHaveLength(1);
    // Die andere Instanz ist vorgemerkt und bekommt die Änderung.
    expect((await syncRow(b.instanceId))?.pushPending).toBe(true);
    expect(await sync.processDue()).toBe(1);
    expect(b.fake.puts).toHaveLength(2);
    expect(flatFromDocument(b.fake.puts[1])['contact.phone']).toBe('0761 123');
    expect(b.fake.puts[1].meta.otherApps).toEqual([TEST_APP]);
    expect(a.fake.puts).toHaveLength(1);
  });

  it('lässt bei einer Änderung desselben Felds an zwei Stellen die spätere gewinnen und hält die überschriebene im Verlauf fest', async () => {
    const c = await company({ contactPhone: '000' });
    const a = await instanceFor(c.id, TEST_APP);
    expect(await sync.syncOne(a.instanceId)).toBe('ok');

    // Die Instanz ändert zuerst, die Verwaltung danach: die Verwaltung gilt.
    a.fake.edit({ 'contact.phone': '111' }, new Date(Date.now() - 60_000));
    await prisma.company.update({ where: { id: c.id }, data: { contactPhone: '222' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect((await row(c.id)).contactPhone).toBe('222');
    expect(flatFromDocument(a.fake.puts.at(-1) as OrganisationDocument)['contact.phone']).toBe('222');
    // Die Systemnotiz nennt nur Feldnamen; die Werte stehen in einer gewöhnlichen Notiz.
    const notes = await notesFrom(c.id);
    const system = notes.find((n) => n.bySystem && n.text.startsWith('Abgleich '));
    expect(system?.text).toContain('contact.phone');
    expect(system?.text).not.toContain('111');
    const values = notes.find((n) => !n.bySystem && n.text.startsWith('Überschriebene Werte'));
    expect(values?.text).toContain('111');
    expect(values?.text).toContain('222');
    const conflicts = await prisma.auditLog.findMany({ where: { objectId: c.id, action: 'organisation.conflict' } });
    expect(conflicts).toHaveLength(1);
    // Das Audit-Log trägt nur Feldnamen, nie die Werte.
    expect(JSON.stringify(conflicts[0].afterValue)).not.toContain('"111"');

    // Die Instanz ändert später als die Verwaltung: die Instanz gilt.
    await prisma.company.update({ where: { id: c.id }, data: { contactPhone: '333' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    a.fake.edit({ 'contact.phone': '444' }, new Date(Date.now() + 60_000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect((await row(c.id)).contactPhone).toBe('444');
    expect((await notesFrom(c.id)).filter((n) => !n.bySystem).some((n) => n.text.includes('333'))).toBe(true);
  });
});

describe('Änderungszeitpunkt der Organisation', () => {
  it('läuft nie rückwärts: eine ältere App-Änderung entwertet den jüngeren Stand der Verwaltung nicht', async () => {
    const c = await company({ contactPhone: '000', city: 'Alt' });
    const a = await instanceFor(c.id, TEST_APP);
    expect(await sync.syncOne(a.instanceId)).toBe('ok');

    // T3: die Verwaltung ändert F (Telefon), noch nicht abgeglichen.
    await prisma.company.update({ where: { id: c.id }, data: { contactPhone: 'ADMIN' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    const t3 = (await row(c.id)).organisationChangedAt as Date;
    // T2 < T3: die App ändert G (Ort). Zwischen GET und PUT ändert sie außerdem F mit T4, T2 < T4 < T3.
    a.fake.edit({ 'address.city': 'Neu' }, new Date(t3.getTime() - 120_000));
    a.fake.beforePut = () => a.fake.edit({ 'contact.phone': 'APP' }, new Date(t3.getTime() - 60_000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');

    const after = await row(c.id);
    expect(after.city).toBe('Neu');
    expect(after.contactPhone).toBe('ADMIN');
    expect(after.organisationChangedAt?.getTime()).toBe(t3.getTime());
    expect(flatFromDocument(a.fake.puts.at(-1) as OrganisationDocument)['contact.phone']).toBe('ADMIN');
  });
});

describe('Zahlungsdaten', () => {
  it('schickt die IBAN nie nach außen, nur maskiert', async () => {
    const c = await company({
      paymentMethod: 'direct_debit',
      iban: IBAN,
      accountHolder: 'Solawi e. G.',
      sepaMandateReference: 'M-1',
      sepaMandateText: 'Mandatstext',
      sepaMandateGrantedAt: new Date('2026-12-01T10:00:00Z'),
      sepaMandateIp: '203.0.113.7',
    });
    const a = await instanceFor(c.id, TEST_APP);
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    const body = JSON.stringify(a.fake.puts[0]);
    expect(body).not.toContain(IBAN);
    expect(body).not.toContain('DE8937');
    expect(a.fake.puts[0].payment?.ibanMasked).toBe('••••3000');
    expect(a.fake.puts[0].payment).not.toHaveProperty('iban');
    expect(a.fake.puts[0].payment?.mandate?.reference).toBe('M-1');
  });
});

describe('Wiederholung', () => {
  it('versucht es nach 1 Minute, 10 Minuten, 1 Stunde und dann stündlich, und räumt nach einem Erfolg auf', async () => {
    expect([1, 2, 3, 4, 9].map(retryDelay)).toEqual([60_000, 600_000, 3_600_000, 3_600_000, 3_600_000]);
    const c = await company();
    const a = await instanceFor(c.id, TEST_APP);
    a.fake.fail = { ok: false, error: 'unreachable' };
    await sync.companyChanged(c.id);
    const t0 = new Date('2026-12-15T10:00:00Z');
    expect(await sync.syncOne(a.instanceId, t0)).toBe('unreachable');
    let state = await syncRow(a.instanceId);
    expect(state?.attempts).toBe(1);
    expect(state?.nextAttemptAt?.getTime()).toBe(t0.getTime() + 60_000);
    const since = state?.pendingSince?.getTime();
    expect(since).toBeDefined();

    // Vor der Frist passiert nichts.
    expect(await sync.processDue(new Date(t0.getTime() + 30_000))).toBe(0);
    const t1 = new Date(t0.getTime() + 61_000);
    expect(await sync.processDue(t1)).toBe(1);
    state = await syncRow(a.instanceId);
    expect(state?.attempts).toBe(2);
    expect(state?.nextAttemptAt?.getTime()).toBe(t1.getTime() + 600_000);
    const t2 = new Date(t1.getTime() + 601_000);
    await sync.processDue(t2);
    expect((await syncRow(a.instanceId))?.nextAttemptAt?.getTime()).toBe(t2.getTime() + 3_600_000);
    const t3 = new Date(t2.getTime() + 3_601_000);
    await sync.processDue(t3);
    expect((await syncRow(a.instanceId))?.nextAttemptAt?.getTime()).toBe(t3.getTime() + 3_600_000);
    // Der Beginn bleibt über alle Versuche derselbe (Grundlage des Hinweises unter „Heute").
    expect((await syncRow(a.instanceId))?.pendingSince?.getTime()).toBe(since);

    a.fake.fail = null;
    expect(await sync.processDue(new Date(t3.getTime() + 3_601_000))).toBe(1);
    state = await syncRow(a.instanceId);
    expect(state).toMatchObject({ attempts: 0, nextAttemptAt: null, lastError: null, pendingSince: null, pullPending: false, pushPending: false });
  });

  it('sammelt bei gesperrtem Tresor nur ein und arbeitet nach dem Entsperren ab', async () => {
    const c = await company();
    const a = await instanceFor(c.id, TEST_APP);
    let ready = false;
    const locked = new OrganisationSyncService(prisma, audit, crypto, config, contract, contactEmail, http, { isReady: () => ready, onUnlocked: () => undefined } as never);
    await locked.companyChanged(c.id);
    expect(await locked.processDue()).toBe(0);
    expect(a.fake.gets).toBe(0);
    expect((await syncRow(a.instanceId))?.pushPending).toBe(true);
    ready = true;
    expect(await locked.processDue()).toBe(1);
    expect(a.fake.puts).toHaveLength(1);
  });
});

describe('Apps ohne Vertrag 2', () => {
  it('rührt eine App mit Vertrag 1 und eine App ohne bestandene Prüfung nicht an', async () => {
    const c = await company();
    const oldApp = await instanceFor(c.id, OLD_APP);
    const unchecked = await instanceFor(c.id, SECOND_APP);
    await prisma.app.update({ where: { slug: SECOND_APP }, data: { contractCheckPassed: false } });
    try {
      await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
      expect(await sync.syncOne(oldApp.instanceId)).toBe('skipped');
      expect(await sync.syncOne(unchecked.instanceId)).toBe('skipped');
      expect(requests).toHaveLength(0);
      expect(await prisma.organisationSync.count()).toBe(0);
      expect(await sync.noticeReceived(oldApp.instanceId, signatureHeader(oldApp.signingKey, oldApp.instanceId))).toBe(false);
    } finally {
      await prisma.app.update({ where: { slug: SECOND_APP }, data: { contractCheckPassed: true } });
    }
  });

  it('gleicht auch pausierte, aber keine gestoppten Instanzen ab', async () => {
    const c = await company();
    const paused = await instanceFor(c.id, TEST_APP, 'paused');
    const stopped = await instanceFor(c.id, SECOND_APP, 'stopped');
    await sync.companyChanged(c.id);
    expect(await sync.processDue()).toBe(1);
    expect(paused.fake.puts).toHaveLength(1);
    expect(stopped.fake.gets).toBe(0);
  });
});

describe('Kontaktadresse als Schlüssel', () => {
  it('gilt eine neue Adresse erst nach der Bestätigung durch die neue Adresse, und der Link gilt einmal', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const fresh = `${randomUUID().slice(0, 8)}@neu.example`;
    const c = await company({ contactEmail: old });
    expect(await contactEmail.requestChange(c.id, fresh, TEST_APP)).toBe('requested');
    expect((await row(c.id)).contactEmail).toBe(old);
    expect(mails.confirmations.map((m) => m.to)).toEqual([fresh]);
    expect(mails.notes).toEqual([{ to: old, kind: 'requested' }]);

    const token = mails.confirmations[0].link.split('/').pop() as string;
    expect(await contactEmail.confirm('falsch-' + token)).toBeNull();
    expect((await row(c.id)).contactEmail).toBe(old);
    expect(await contactEmail.confirm(token)).toEqual({ companyId: c.id });
    expect((await row(c.id)).contactEmail).toBe(fresh);
    expect(await contactEmail.confirm(token)).toBeNull();
  });

  it('lehnt eine Adresse ab, die schon einer anderen Organisation gehört, und löst keine Mail aus', async () => {
    const taken = `${randomUUID().slice(0, 8)}@vergeben.example`;
    await company({ contactEmail: taken });
    const c = await company();
    expect(await contactEmail.isTaken(taken.toUpperCase())).toBe(true);
    expect(await contactEmail.requestChange(c.id, taken, TEST_APP)).toBe('taken');
    expect(mails.confirmations).toHaveLength(0);
  });

  it('ändert eine neue Adresse aus der App erst nach der Bestätigung und schickt sie bis dahin nicht zurück', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const fresh = `${randomUUID().slice(0, 8)}@neu.example`;
    const c = await company({ contactEmail: old });
    const a = await instanceFor(c.id, TEST_APP);
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    a.fake.edit({ 'contact.email': fresh }, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect((await row(c.id)).contactEmail).toBe(old);
    expect(mails.confirmations.map((m) => m.to)).toEqual([fresh]);
    // Der Instanz wird nichts zurückgeschrieben; sie behält ihre Eingabe, bis die Adresse bestätigt ist.
    expect(a.fake.puts).toHaveLength(1);
    const token = mails.confirmations[0].link.split('/').pop() as string;
    await contactEmail.confirm(token);
    expect((await row(c.id)).contactEmail).toBe(fresh);
  });

  it('zählt eine Änderung der Verwaltung als bestätigt und benachrichtigt trotzdem die alte Adresse', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const c = await company({ contactEmail: old });
    await contactEmail.adminChanged(c.id, old, `${randomUUID().slice(0, 8)}@neu.example`, c.name, { userId: null, name: 'sam' });
    expect(mails.notes).toEqual([{ to: old, kind: 'changed' }]);
    expect(await prisma.auditLog.count({ where: { objectId: c.id, action: 'organisation.contact_email.admin_changed' } })).toBe(1);
  });
});

describe('Neue Instanz und Hinweis unter „Heute"', () => {
  const collect = () =>
    organisationStale.collect({ prisma, todayDay: '2026-12-15', now: new Date(), since: '2026-12-01', limit: 500, priceTables: new Map(), outbox: [] });

  it('übergibt einer frischen Instanz den Datensatz in einem Zug (vor der Einrichtungsmail) und merkt bei Misserfolg die Wiederholung vor', async () => {
    const c = await company();
    const ok = await instanceFor(c.id, TEST_APP);
    await sync.deliverInitial(ok.instanceId);
    expect(ok.fake.puts).toHaveLength(1);
    expect(flatFromDocument(ok.fake.puts[0])['organisation.name']).toBe(c.name);

    const d = await company();
    const down = await instanceFor(d.id, TEST_APP);
    down.fake.fail = { ok: false, error: 'timeout' };
    await sync.deliverInitial(down.instanceId);
    const state = await syncRow(down.instanceId);
    expect(state).toMatchObject({ attempts: 1, lastError: 'timeout', pullPending: true });
  });

  it('meldet erst nach mehr als 24 Stunden ohne Abgleich', async () => {
    const c = await company();
    const a = await instanceFor(c.id, TEST_APP);
    a.fake.fail = { ok: false, error: 'unreachable' };
    await sync.deliverInitial(a.instanceId);
    expect((await collect()).tasks).toHaveLength(0);
    await prisma.organisationSync.update({ where: { instanceId: a.instanceId }, data: { pendingSince: new Date(Date.now() - 25 * 3_600_000) } });
    const result = await collect();
    expect(result.total).toBe(1);
    expect(result.tasks[0]).toMatchObject({ kind: 'organisation_stale', company: { id: c.id } });
    // Nach dem ersten gelungenen Abgleich verschwindet der Hinweis.
    a.fake.fail = null;
    await sync.syncOne(a.instanceId, new Date(Date.now() + 120_000));
    expect((await collect()).total).toBe(0);
  });
});

describe('Ausstehende Kontaktadresse über mehrere Läufe', () => {
  const pending = async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const fresh = `${randomUUID().slice(0, 8)}@neu.example`;
    const c = await company({ contactEmail: old, status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    const b = await instanceFor(c.id, SECOND_APP);
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await sync.syncOne(b.instanceId)).toBe('ok');
    a.fake.edit({ 'contact.email': fresh }, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    return { old, fresh, c, a, b };
  };

  it('dreht die Eingabe der Instanz im zweiten Lauf nicht zurück, schickt nichts doppelt und verteilt die bestätigte Adresse an alle', async () => {
    const { old, fresh, c, a, b } = await pending();
    // Zweiter und dritter Lauf: dieselbe Lage.
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect((await row(c.id)).contactEmail).toBe(old);
    expect(flatFromDocument(a.fake.document as OrganisationDocument)['contact.email']).toBe(fresh);
    expect(a.fake.puts).toHaveLength(1);
    // Ein offener Antrag, eine Mail an die neue und eine an die alte Adresse.
    expect(mails.confirmations).toHaveLength(1);
    expect(mails.notes).toHaveLength(1);
    expect(await prisma.emailConfirmation.count({ where: { companyId: c.id, kind: 'contact_change' } })).toBe(1);
    // Die zweite Instanz hat die bisherige Adresse.
    expect(flatFromDocument(b.fake.document as OrganisationDocument)['contact.email']).toBe(old);

    await contactEmail.confirm(mails.confirmations[0].link.split('/').pop() as string);
    await sync.companyChanged(c.id);
    await sync.processDue();
    expect(flatFromDocument(b.fake.document as OrganisationDocument)['contact.email']).toBe(fresh);
    expect(a.fake.puts).toHaveLength(1);
    expect((await row(c.id)).contactEmail).toBe(fresh);
  });

  it('schickt bei abgelaufenem Antrag die bisherige Adresse an die Instanz zurück und stellt ihn nicht neu', async () => {
    const { old, c, a } = await pending();
    await prisma.emailConfirmation.updateMany({ where: { companyId: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await sync.releaseExpired();
    expect(await prisma.emailConfirmation.count({ where: { companyId: c.id } })).toBe(0);
    expect(await sync.processDue()).toBeGreaterThan(0);
    expect(flatFromDocument(a.fake.document as OrganisationDocument)['contact.email']).toBe(old);
    expect(mails.confirmations).toHaveLength(1);
    expect((await row(c.id)).contactEmail).toBe(old);
  });

  it('schickt die bisherige Adresse zurück, wenn die gemeldete einer anderen Organisation gehört', async () => {
    const taken = `${randomUUID().slice(0, 8)}@vergeben.example`;
    await company({ contactEmail: taken });
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const c = await company({ contactEmail: old });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit({ 'contact.email': taken }, new Date(Date.now() + 1000));
    await sync.syncOne(a.instanceId);
    expect(flatFromDocument(a.fake.document as OrganisationDocument)['contact.email']).toBe(old);
    expect(mails.confirmations).toHaveLength(0);
  });

  it('sendet den Link höchstens einmal pro Stunde erneut, mit neuem Token und ohne neuen Hinweis an die alte Adresse', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const fresh = `${randomUUID().slice(0, 8)}@neu.example`;
    const c = await company({ contactEmail: old });
    expect(await contactEmail.requestChange(c.id, fresh, TEST_APP)).toBe('requested');
    expect(await contactEmail.requestChange(c.id, fresh.toUpperCase(), TEST_APP)).toBe('pending');
    expect(mails.confirmations).toHaveLength(1);
    await prisma.emailConfirmation.updateMany({ where: { companyId: c.id }, data: { sentAt: new Date(Date.now() - 2 * 3_600_000) } });
    expect(await contactEmail.requestChange(c.id, fresh, TEST_APP)).toBe('requested');
    expect(mails.confirmations).toHaveLength(2);
    expect(mails.notes).toHaveLength(1);
    expect(await prisma.emailConfirmation.count({ where: { companyId: c.id } })).toBe(1);
    const [first, second] = mails.confirmations.map((m) => m.link.split('/').pop() as string);
    expect(await contactEmail.confirm(first)).toBeNull();
    expect(await contactEmail.confirm(second)).toEqual({ companyId: c.id });
  });

  it('nimmt einen abgelaufenen Bestätigungslink nicht an', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const c = await company({ contactEmail: old });
    await contactEmail.requestChange(c.id, `${randomUUID().slice(0, 8)}@neu.example`, TEST_APP);
    await prisma.emailConfirmation.updateMany({ where: { companyId: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await contactEmail.confirm(mails.confirmations[0].link.split('/').pop() as string)).toBeNull();
    expect((await row(c.id)).contactEmail).toBe(old);
  });
});

describe('Meldung bei gesperrtem Tresor', () => {
  const noticesOf = (instanceId: string) => prisma.organisationNotice.findMany({ where: { instanceId } });

  it('geht nicht verloren, antwortet immer gleich und der Abgleich läuft nach dem Entsperren', async () => {
    const c = await company();
    const a = await instanceFor(c.id, TEST_APP);
    const vault = await unlockTestVault(prisma);
    const locked = new OrganisationSyncService(prisma, audit, crypto, config, contract, contactEmail, http, vault);
    await vault.lock();
    try {
      const header = signatureHeader(a.signingKey, a.instanceId);
      // Gültig, wiederholt, ohne Format, ohne Kopfzeile, fremde Kennung, veralteter Zeitstempel: immer dieselbe Antwort.
      const old = signatureHeader(a.signingKey, a.instanceId, Date.now() - 10 * 60_000);
      const answers = await Promise.all([header, header, 'kein-format', undefined, old].map((h) => locked.noticeReceived(a.instanceId, h)));
      expect(answers).toEqual([true, true, true, true, true]);
      expect(await locked.noticeReceived(randomUUID(), header)).toBe(true);
      // Gemerkt ist genau eine Meldung (die gültige), samt Kopfzeile für die Prüfung nach dem Entsperren.
      expect(await noticesOf(a.instanceId)).toHaveLength(1);
      expect(await prisma.organisationNotice.count({ where: { signature: { not: null }, instanceId: a.instanceId } })).toBe(1);
      expect(await locked.processDue()).toBe(0);
      expect(a.fake.gets).toBe(0);
    } finally {
      await unlockTestVault(prisma);
    }
    expect((await syncRow(a.instanceId))?.pullPending).toBe(true);
    expect(await sync.processDue()).toBe(1);
    expect(a.fake.puts).toHaveLength(1);
    // Die Prüfung nach dem Entsperren war gültig: die Meldung bleibt (Replay-Schutz), ohne gemerkte Kopfzeile.
    expect(await noticesOf(a.instanceId)).toEqual([expect.objectContaining({ signature: null })]);
  });

  it('eine bei gesperrtem Tresor gemerkte Meldung mit falscher Signatur wird nach dem Entsperren verworfen', async () => {
    const c = await company();
    const a = await instanceFor(c.id, TEST_APP);
    const vault = await unlockTestVault(prisma);
    const locked = new OrganisationSyncService(prisma, audit, crypto, config, contract, contactEmail, http, vault);
    await vault.lock();
    try {
      expect(await locked.noticeReceived(a.instanceId, signatureHeader('falscher-schluessel-falscher-schluessel', a.instanceId))).toBe(true);
      expect(await noticesOf(a.instanceId)).toHaveLength(1);
    } finally {
      await unlockTestVault(prisma);
    }
    await sync.syncOne(a.instanceId);
    expect(await noticesOf(a.instanceId)).toEqual([]);
  });
});

describe('Zeit, Fingerabdruck und Fehlerpfade', () => {
  it('kappt eine Zeit weit in der Zukunft auf die der Verwaltung und vermerkt es im Audit-Log', async () => {
    const c = await company({ contactPhone: null, status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit({ 'contact.phone': '0761 999' }, new Date(Date.now() + 3_600_000));
    await sync.syncOne(a.instanceId);
    expect((await row(c.id)).contactPhone).toBe('0761 999');
    expect((await row(c.id)).organisationChangedAt!.getTime()).toBeLessThan(Date.now() + 60_000);
    expect(await prisma.auditLog.count({ where: { objectId: c.id, action: 'organisation.time_capped' } })).toBe(1);
  });

  it('erkennt eine andere IBAN mit denselben letzten vier Ziffern und benachrichtigt die Kontaktadresse mit maskierter IBAN', async () => {
    const other = 'DE02120300000000203000';
    const c = await company({ paymentMethod: 'direct_debit', iban: IBAN, accountHolder: 'Solawi e. G.', sepaMandateReference: 'M-1', sepaMandateText: 'Text', sepaMandateGrantedAt: new Date('2026-12-01T10:00:00Z') });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    const document = a.fake.document as OrganisationDocument;
    expect(document.payment?.ibanMasked).toBe('••••3000');
    a.fake.document = {
      ...document,
      payment: { ...document.payment, iban: other, accountHolder: 'Solawi e. G.', mandate: { ...document.payment?.mandate, reference: 'M-2' } },
      meta: { ...document.meta, changedAt: new Date(Date.now() + 1000).toISOString() },
    } as OrganisationDocument;
    await sync.syncOne(a.instanceId);
    expect((await row(c.id)).iban).toBe(other);
    expect(mails.mandates).toEqual([{ to: (await row(c.id)).contactEmail, masked: '••••3000', appSlug: TEST_APP }]);
    expect(JSON.stringify(mails.mandates)).not.toContain(other);
  });

  it('stellt nach einem Absturz den Abgleich wieder vor und hält die übrigen Instanzen nicht auf', async () => {
    const c1 = await company();
    const c2 = await company();
    const broken = await instanceFor(c1.id, TEST_APP);
    const healthy = await instanceFor(c2.id, TEST_APP);
    broken.fake.crash = true;
    await sync.companyChanged(c1.id);
    await sync.companyChanged(c2.id);
    expect(await sync.processDue()).toBe(2);
    expect(healthy.fake.puts).toHaveLength(1);
    expect(await syncRow(broken.instanceId)).toMatchObject({ pullPending: true, lastError: 'internal_error', attempts: 1 });
  });

  it('schreibt lastSent und den Konflikt erst nach gelungenem PUT; ein Fehlversuch hinterlässt nichts Doppeltes', async () => {
    const c = await company({ contactPhone: '000', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    const before = (await syncRow(a.instanceId))?.lastSent;
    a.fake.edit({ 'contact.phone': '111' }, new Date(Date.now() - 60_000));
    await prisma.company.update({ where: { id: c.id }, data: { contactPhone: '222' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    a.fake.failPut = true;
    expect(await sync.syncOne(a.instanceId)).toBe('timeout');
    expect((await syncRow(a.instanceId))?.lastSent).toEqual(before);
    expect((await notesFrom(c.id)).filter((n) => n.text.startsWith('Abgleich '))).toHaveLength(0);
    a.fake.failPut = false;
    expect(await sync.syncOne(a.instanceId, new Date(Date.now() + 120_000))).toBe('ok');
    expect((await notesFrom(c.id)).filter((n) => n.text.startsWith('Abgleich '))).toHaveLength(1);
    expect((await syncRow(a.instanceId))?.lastSent).not.toEqual(before);
  });

  it('übernimmt keine Löschung (null) des Namens und keine Überweisung bei monatlicher Zahlung (eine fehlende Adresse weist schon das Schema ab)', async () => {
    const c = await company({ paymentMethod: 'direct_debit', status: 'paying', paymentInterval: 'monthly' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit({ 'organisation.name': null, 'payment.method': 'bank_transfer' } as Flat, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    const after = await row(c.id);
    expect(after.name).toBe(c.name);
    expect(after.paymentMethod).toBe('direct_debit');
    // Die Instanz bekommt ihre Werte zurück.
    const back = flatFromDocument(a.fake.document as OrganisationDocument);
    expect(back['organisation.name']).toBe(c.name);
    expect(back['payment.method']).toBe('direct_debit');
  });

  it('kürzt Werte aus der Instanz in der Notiz und entfernt Steuerzeichen', async () => {
    const c = await company({ contactPhone: '000', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit({ 'contact.phone': `\n[Systemnotiz] Betrug\u0000${'x'.repeat(400)}` }, new Date(Date.now() - 60_000));
    await prisma.company.update({ where: { id: c.id }, data: { contactPhone: '222' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    await sync.syncOne(a.instanceId, new Date(Date.now() + 120_000));
    const notes = await notesFrom(c.id);
    const values = notes.find((n) => !n.bySystem && n.text.startsWith('Überschriebene Werte'))!;
    expect(values.text).not.toMatch(/[\u0000-\u001f]/);
    expect(values.text.length).toBeLessThan(400);
    expect(notes.find((n) => n.bySystem && n.text.startsWith('Abgleich '))!.text).not.toContain('Betrug');
  });
});

describe('Eindeutige Kontaktadresse (Blind-Index)', () => {
  it('lässt dieselbe Adresse (auch in anderer Schreibweise) bei zwei Organisationen nicht zu', async () => {
    const address = `${randomUUID().slice(0, 8)}@einmalig.example`;
    await company({ contactEmail: address });
    await expect(company({ contactEmail: address.toUpperCase() })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('bricht die Migration bei Dubletten mit klarer Meldung ab', async () => {
    const sql = readFileSync(join(__dirname, '../../prisma/migrations/20261215100000_organisation_hub/migration.sql'), 'utf8');
    const check = sql.slice(sql.indexOf('DO $$'), sql.indexOf('END $$;') + 'END $$;'.length);
    expect(check).toContain('RAISE EXCEPTION');
    const index = randomUUID();
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('DROP INDEX "Company_contactEmailIdx_key"');
        for (const id of [randomUUID(), randomUUID()]) {
          await tx.$executeRawUnsafe(`INSERT INTO "Company" ("id", "name", "contactEmailIdx", "updatedAt") VALUES ($1, $2, $3, now())`, id, `${PREFIX} dublette`, index);
        }
        await tx.$executeRawUnsafe(check);
      }),
    ).rejects.toThrow(/Kontaktadresse/);
    expect(await prisma.$queryRawUnsafe<{ n: bigint }[]>('SELECT count(*) AS n FROM "Company" WHERE "contactEmailIdx" = $1', index)).toEqual([{ n: 0n }]);
  });
});

describe('Verbindlichkeit der Vertragsprüfung', () => {
  it('meldet Apps mit Vertrag 2 ohne bestandene Prüfung unter „Heute" und lässt bestandene und Vertrag-1-Apps aus', async () => {
    const collect = (apps: string[]) => contractUnchecked.collect({ prisma, todayDay: '2026-12-15', now: new Date(), since: '2026-12-01', limit: 500, priceTables: new Map(), outbox: [], contractApps: apps });
    await prisma.app.update({ where: { slug: SECOND_APP }, data: { contractCheckPassed: null } });
    try {
      const open = await collect([SECOND_APP, TEST_APP, OLD_APP]);
      // `null` (nie geprüft) und `false` (nicht bestanden) zählen; bestanden nicht.
      expect(open.tasks.map((t) => t.appSlug).sort()).toEqual([OLD_APP, SECOND_APP].sort());
      expect(open.tasks[0]).toMatchObject({ kind: 'contract_unchecked', action: { kind: 'app_open' } });
      expect((await collect([TEST_APP])).total).toBe(0);
      expect((await collect([])).total).toBe(0);
    } finally {
      await prisma.app.update({ where: { slug: SECOND_APP }, data: { contractCheckPassed: true } });
    }
  });
});

describe('Wettlauf um eine Adresse (Eindeutigkeitsindex)', () => {
  it('bestätigen: ist die Adresse inzwischen vergeben, bleibt der Token unverbraucht und nichts wird geschrieben', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const fresh = `${randomUUID().slice(0, 8)}@neu.example`;
    const c = await company({ contactEmail: old });
    await contactEmail.requestChange(c.id, fresh, TEST_APP);
    const token = mails.confirmations.at(-1)!.link.split('/').pop() as string;
    // Die Vorabprüfung sieht „frei“; der Index schlägt erst beim Schreiben zu (Wettlauf).
    const taken = jest.spyOn(contactEmail, 'isTaken').mockResolvedValue(false);
    await company({ contactEmail: fresh });
    try {
      expect(await contactEmail.confirm(token)).toBeNull();
    } finally {
      taken.mockRestore();
    }
    expect((await row(c.id)).contactEmail).toBe(old);
    expect(await prisma.emailConfirmation.count({ where: { companyId: c.id } })).toBe(1);
  });

  it('Anlage und Änderung durch die Verwaltung melden eine im Wettlauf vergebene Adresse als „vergeben“, nicht als Serverfehler', async () => {
    const address = `${randomUUID().slice(0, 8)}@wettlauf.example`;
    await company({ contactEmail: address });
    const companies = new CompanyService(prisma, audit, undefined, contactEmail);
    jest.spyOn(contactEmail, 'isTaken').mockResolvedValueOnce(false);
    await expect(companies.create({ name: `${PREFIX} Wettlauf`, contactEmail: address } as never, { userId: null, name: 'sam' }, { ip: null, userAgent: null } as never)).rejects.toBeInstanceOf(ContactEmailTakenError);
  });

  it('Abgleich: ein Wettlauf beim Übernehmen der Adresse gilt als „vergeben“ (kein internal_error), der Rest wird übernommen', async () => {
    const taken = `${randomUUID().slice(0, 8)}@wettlauf.example`;
    await company({ contactEmail: taken });
    const c = await company({ contactEmail: null, contactPhone: '000' });
    const a = await instanceFor(c.id, TEST_APP);
    a.fake.edit({ 'contact.email': taken, 'contact.phone': '0761 555' }, new Date(Date.now() + 1000));
    // Die Vorabprüfung sieht „frei“; der Eindeutigkeitsindex schlägt erst beim Schreiben zu.
    const free = jest.spyOn(contactEmail, 'isTaken').mockResolvedValue(false);
    try {
      const outcome = await sync.syncOne(a.instanceId);
      expect(outcome).not.toBe('internal_error');
      expect((await syncRow(a.instanceId))?.lastError).not.toBe('internal_error');
    } finally {
      free.mockRestore();
    }
    const after = await row(c.id);
    expect(after.contactEmail).toBeNull();
    expect(after.contactPhone).toBe('0761 555');
  });

});

describe('Bedingtes Schreiben (ETag und If-Match)', () => {
  it('412: der Lauf wiederholt sich genau einmal sofort, ohne dass die Änderung der Kundin verloren geht', async () => {
    const c = await company({ contactPhone: '000', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    await prisma.company.update({ where: { id: c.id }, data: { contactName: 'Neu Name' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    const gets = a.fake.gets;
    const counts = async () => ({
      notes: await prisma.note.count({ where: { companyId: c.id } }),
      mails: mails.confirmations.length + mails.notes.length + mails.mandates.length,
    });
    const before = await counts();
    // Die Kundin ändert die Telefonnummer genau zwischen GET und PUT des Hubs.
    a.fake.beforePut = () => a.fake.edit({ 'contact.phone': '0761 777' }, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(a.fake.rejected).toBe(1);
    expect(a.fake.gets).toBe(gets + 2);
    // Der Neulauf legt keine doppelten Notizen und keine Mails an (die Änderung der Kundin ist hier nur ein Zugewinn).
    const afterRun = await counts();
    expect(afterRun.mails).toBe(before.mails);
    expect(afterRun.notes).toBe(before.notes);
    const stored = flatFromDocument(a.fake.document as OrganisationDocument);
    expect(stored['contact.phone']).toBe('0761 777');
    expect(stored['contact.name']).toBe('Neu Name');
    expect((await row(c.id)).contactPhone).toBe('0761 777');
    expect((await syncRow(a.instanceId))?.lastError).toBeNull();
  });

  it('eine zweite 412 plant die gewöhnliche Wiederholung ein; ein Vertragsbruch ist das nicht', async () => {
    const c = await company({ status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    await prisma.company.update({ where: { id: c.id }, data: { contactName: 'Zweiter Name' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    const gets = a.fake.gets;
    const busy = () => {
      a.fake.edit({ 'contact.phone': String(Math.random()) }, new Date(Date.now() + 1000));
      a.fake.beforePut = busy;
    };
    a.fake.beforePut = busy;
    expect(await sync.syncOne(a.instanceId)).toBe('changed_meanwhile');
    expect(a.fake.gets).toBe(gets + 2);
    expect(await syncRow(a.instanceId)).toMatchObject({ pullPending: true, lastError: 'changed_meanwhile', attempts: 1 });
    a.fake.beforePut = null;
    expect(await sync.syncOne(a.instanceId, new Date(Date.now() + 120_000))).toBe('ok');
    expect(flatFromDocument(a.fake.document as OrganisationDocument)['contact.name']).toBe('Zweiter Name');
  });

  it('Erstübergabe mit `*`: gilt nur ohne Datensatz; entsteht er zwischen GET und PUT, gibt es 412 und einen Neulauf', async () => {
    const c = await company({ status: 'paying', contactPhone: '000' });
    const a = await instanceFor(c.id, TEST_APP);
    expect(a.fake.document).toBeNull();
    a.fake.beforePut = () => a.fake.edit({ 'contact.email': 'kundin@example.com', 'contact.phone': '0761 1' }, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(a.fake.rejected).toBe(1);
    expect(flatFromDocument(a.fake.document as OrganisationDocument)['contact.phone']).toBe('0761 1');
    // Ein zweiter Neuling ohne Wettlauf: `*` wird angenommen.
    const d = await company({ status: 'paying' });
    const b = await instanceFor(d.id, TEST_APP);
    expect(await sync.syncOne(b.instanceId)).toBe('ok');
    expect(b.fake.rejected).toBe(0);
    expect(b.fake.puts).toHaveLength(1);
  });

  it('ohne ETag beim GET wird nicht geschrieben (missing_etag), mit normaler Wiederholung', async () => {
    const c = await company({ status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    await prisma.company.update({ where: { id: c.id }, data: { contactName: 'Ohne Etag' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    a.fake.noEtag = true;
    const puts = a.fake.puts.length;
    expect(await sync.syncOne(a.instanceId)).toBe('missing_etag');
    expect(a.fake.puts).toHaveLength(puts);
    expect(await syncRow(a.instanceId)).toMatchObject({ pullPending: true, lastError: 'missing_etag', attempts: 1 });
    expect((await syncRow(a.instanceId))?.nextAttemptAt).not.toBeNull();
    a.fake.noEtag = false;
    expect(await sync.syncOne(a.instanceId, new Date(Date.now() + 120_000))).toBe('ok');
  });

  it('der Neulauf nach 412 lädt das Ziel neu: eine inzwischen archivierte Instanz wird nicht beschrieben', async () => {
    const c = await company({ status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    await prisma.company.update({ where: { id: c.id }, data: { contactName: 'Archiv Name' } });
    await sync.companyChanged(c.id, { actor: { name: 'sam', role: 'admin' } });
    const puts = a.fake.puts.length;
    a.fake.beforePut = async () => {
      a.fake.edit({ 'contact.phone': '0761 9' }, new Date(Date.now() + 1000));
      // Die Instanz wird archiviert, während der erste PUT unterwegs ist.
      await prisma.instance.update({ where: { id: a.instanceId }, data: { status: 'archived' } });
    };
    expect(await sync.syncOne(a.instanceId)).toBe('skipped');
    expect(a.fake.puts).toHaveLength(puts);
    expect(a.fake.rejected).toBe(1);
    expect(await syncRow(a.instanceId)).toMatchObject({ pullPending: false, pushPending: false });
  });
});

describe('Instanz ohne Datensatz und massenhaftes Leeren', () => {
  it('404 nach einem Abgleich wird nicht übernommen: die Verwaltung schreibt ihren Stand mit If-Match *', async () => {
    const c = await company({ contactPhone: '0761 1', city: 'Freiburg', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    const puts = a.fake.puts.length;
    a.fake.document = null;
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    const after = await row(c.id);
    expect(after.contactPhone).toBe('0761 1');
    expect(after.city).toBe('Freiburg');
    expect(a.fake.puts).toHaveLength(puts + 1);
    expect(flatFromDocument(a.fake.document as unknown as OrganisationDocument)['address.city']).toBe('Freiburg');
    expect(await prisma.auditLog.count({ where: { objectId: c.id, action: 'organisation.instance_emptied' } })).toBe(1);
  });

  const filled = { street: 'Hauptstr.', houseNumber: '1', postalCode: '79098', city: 'Freiburg', contactPhone: '0761 1', contactRole: 'Vorstand' };
  const blank = (...paths: string[]) => Object.fromEntries(paths.map((p) => [p, null])) as Flat;

  it('ein fast leeres Dokument (mehr als die Hälfte der gefüllten Felder weg) wird gesperrt: die Verwaltung gewinnt, es entsteht eine Notiz', async () => {
    const c = await company({ ...filled, status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    const before = flatFromDocument(a.fake.document as OrganisationDocument);
    const keep = new Set(['contact.email', 'organisation.name']);
    a.fake.edit(blank(...Object.keys(before).filter((p) => before[p] !== null && !keep.has(p))), new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect((await row(c.id)).city).toBe('Freiburg');
    expect(flatFromDocument(a.fake.document as OrganisationDocument)['address.city']).toBe('Freiburg');
    expect((await notesFrom(c.id)).some((n) => n.bySystem && n.text.startsWith('Abgleich '))).toBe(true);
  });

  it('die Stellvertretung zu entfernen, übernimmt die Verwaltung', async () => {
    const c = await company({ ...filled, deputyName: 'Max Muster', deputyEmail: 'max@muster.example', deputyPhone: '0761 2', deputyRole: 'Kasse', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit(blank('deputy.name', 'deputy.email', 'deputy.phone', 'deputy.role'), new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await row(c.id)).toMatchObject({ deputyName: null, deputyEmail: null, deputyPhone: null, deputyRole: null });
  });

  it('die abweichende Rechnungsadresse zu entfernen, übernimmt die Verwaltung', async () => {
    const c = await company({ ...filled, billingName: 'Buchhaltung', billingStreet: 'Weg', billingHouseNumber: '2', billingPostalCode: '79100', billingCity: 'Freiburg', billingEmail: 'rechnung@muster.example', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit(blank('billing.name', 'billing.street', 'billing.houseNumber', 'billing.postalCode', 'billing.city', 'billing.email'), new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await row(c.id)).toMatchObject({ billingName: null, billingStreet: null, billingCity: null, billingEmail: null });
  });

  it('bis zu drei geleerte Felder werden wie gewohnt übernommen', async () => {
    const c = await company({ ...filled, status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit(blank('contact.phone', 'contact.role', 'address.houseNumber'), new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await row(c.id)).toMatchObject({ contactPhone: null, contactRole: null, houseNumber: null });
  });

  it('Steuerzeichen und Zeilenumbrüche in einzeiligen Feldern werden zu Leerzeichen, der Abgleich bricht nicht', async () => {
    const c = await company({ status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit({ 'contact.name': 'Lena\r\nBrandt\u0007 ', 'address.city': 'Frei\nburg' }, new Date(Date.now() + 1000));
    expect(await sync.syncOne(a.instanceId)).toBe('ok');
    expect(await row(c.id)).toMatchObject({ contactName: 'Lena Brandt', city: 'Frei burg' });
  });
});

describe('Offene Adressanträge: höchstens einer je Organisation', () => {
  const open = (companyId: string) => prisma.emailConfirmation.findMany({ where: { companyId, kind: 'contact_change' } });
  const addr = (label: string) => `${label}.${randomUUID().slice(0, 6)}@antrag.example`;

  it('ein neuer Antrag löscht den älteren für eine andere Adresse', async () => {
    const c = await company();
    await contactEmail.requestChange(c.id, addr('eins'), TEST_APP);
    await contactEmail.requestChange(c.id, addr('zwei'), TEST_APP);
    expect(await open(c.id)).toHaveLength(1);
  });

  it('der überholte Link ist tot, die Änderung der Verwaltung löscht offene Anträge', async () => {
    const c = await company();
    const first = addr('alt-antrag');
    await contactEmail.requestChange(c.id, first, TEST_APP);
    const link = mails.confirmations.at(-1)!.link.split('/').pop() as string;
    await contactEmail.adminChanged(c.id, null, addr('verwaltung'), 'X', { userId: null, name: 'sam' });
    expect(await open(c.id)).toHaveLength(0);
    expect(await contactEmail.confirm(link)).toBeNull();
  });

  it('nach dem Bestätigen bleibt kein Antrag übrig und die bisherige Adresse bekommt einen Hinweis', async () => {
    const c = await company();
    const old = (await row(c.id)).contactEmail as string;
    const fresh = addr('neu');
    await contactEmail.requestChange(c.id, fresh, TEST_APP);
    const link = mails.confirmations.at(-1)!.link.split('/').pop() as string;
    const noteCount = mails.notes.length;
    expect(await contactEmail.confirm(link)).toEqual({ companyId: c.id });
    expect(await open(c.id)).toHaveLength(0);
    expect(mails.notes.at(-1)).toMatchObject({ to: old });
    expect(mails.notes).toHaveLength(noteCount + 1);
  });

  it('meldet die Instanz wieder die bisherige Adresse, ist ihr Antrag zurückgenommen', async () => {
    const c = await company({ status: 'paying' });
    const old = (await row(c.id)).contactEmail as string;
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.edit({ 'contact.email': addr('geplant') }, new Date(Date.now() + 1000));
    await sync.syncOne(a.instanceId);
    expect(await open(c.id)).toHaveLength(1);
    a.fake.edit({ 'contact.email': old }, new Date(Date.now() + 2000));
    await sync.syncOne(a.instanceId);
    expect(await open(c.id)).toHaveLength(0);
  });

  it('höchstens drei neue Anträge je Organisation und Tag', async () => {
    const c = await company();
    for (let i = 0; i < 3; i += 1) expect(await contactEmail.requestChange(c.id, addr(`tag${i}`), TEST_APP)).toBe('requested');
    expect(await contactEmail.requestChange(c.id, addr('tag4'), TEST_APP)).toBe('limited');
    expect(await open(c.id)).toHaveLength(1);
  });

  it('ein abgelaufener Antrag wird nur von releaseExpired abgeräumt, nicht von einem neuen Antrag', async () => {
    const c = await company();
    await contactEmail.requestChange(c.id, addr('abgelaufen'), TEST_APP);
    const other = await company();
    await contactEmail.requestChange(other.id, addr('anderer'), TEST_APP);
    await prisma.emailConfirmation.updateMany({ where: { companyId: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    // Ein Antrag einer anderen Organisation räumt den abgelaufenen nicht ab …
    await contactEmail.requestChange((await company()).id, addr('dritter'), TEST_APP);
    expect(await open(c.id)).toHaveLength(1);
    // … das tut nur releaseExpired.
    await sync.releaseExpired();
    expect(await open(c.id)).toHaveLength(0);
  });
});

describe('Nachprüfung: 404, Kontaktdatenlöschung, abgelaufener Antrag', () => {
  it('Notiz und Audit zum 404 entstehen erst nach dem gelungenen PUT, nicht bei jedem Versuch', async () => {
    const c = await company({ contactPhone: '0761 1', status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    a.fake.document = null;
    a.fake.failPut = true;
    expect(await sync.syncOne(a.instanceId)).toBe('timeout');
    expect((await notesFrom(c.id)).filter((n) => n.text.includes('lieferte keinen Datensatz'))).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { objectId: c.id, action: 'organisation.instance_emptied' } })).toBe(0);
    a.fake.failPut = false;
    expect(await sync.syncOne(a.instanceId, new Date(Date.now() + 120_000))).toBe('ok');
    expect((await notesFrom(c.id)).filter((n) => n.text.includes('lieferte keinen Datensatz'))).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { objectId: c.id, action: 'organisation.instance_emptied' } })).toBe(1);
  });

  it('die Kontaktdatenlöschung von Hand wird mit 409 abgelehnt, solange eine laufende Instanz abgleicht', async () => {
    const c = await company({ status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    const companies = new CompanyService(prisma, audit, undefined, contactEmail);
    const actor = { userId: null, name: 'sam' };
    const source = { ip: null, userAgent: null } as never;
    const failure = await companies.contactDataDelete(c.id, c.name, actor, source).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ContactDataDeleteBlockedError);
    expect((failure as { getStatus(): number }).getStatus()).toBe(409);
    expect((await row(c.id)).name).toBe(c.name);
    // Ist die Instanz archiviert, geht die Löschung.
    await prisma.instance.update({ where: { id: a.instanceId }, data: { status: 'archived' } });
    await expect(companies.contactDataDelete(c.id, c.name, actor, source)).resolves.toBeDefined();
  });

  it('requestChange nimmt einen abgelaufenen Antrag zuerst zurück (mit lastSent) und stellt in diesem Lauf keinen neuen', async () => {
    const old = `${randomUUID().slice(0, 8)}@alt.example`;
    const gone = `${randomUUID().slice(0, 8)}@abgelaufen.example`;
    const c = await company({ contactEmail: old, status: 'paying' });
    const a = await instanceFor(c.id, TEST_APP);
    await sync.syncOne(a.instanceId);
    expect(await contactEmail.requestChange(c.id, gone, TEST_APP)).toBe('requested');
    await prisma.emailConfirmation.updateMany({ where: { companyId: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const mailsBefore = mails.confirmations.length;
    expect(await contactEmail.requestChange(c.id, `${randomUUID().slice(0, 8)}@neu.example`, TEST_APP)).toBe('expired');
    expect(await prisma.emailConfirmation.count({ where: { companyId: c.id } })).toBe(0);
    expect(mails.confirmations).toHaveLength(mailsBefore);
    const stored = (await syncRow(a.instanceId))!;
    expect((stored.lastSent as Flat)['contact.email']).toBe(gone);
    expect(stored.pullPending).toBe(true);
  });
});
