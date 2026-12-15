import { ConfigService } from '@nestjs/config';
import { CryptoService } from '../crypto/crypto.service';
import { PROVISIONING_PRESET } from '../manifest/sections/provisioning';
import { OrganisationSyncService } from '../organisation/organisation-sync.service';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { InstanceContractService } from '../instances/instance-contract.service';
import type { InstanceBackupService } from '../instances/instance-backup.service';
import { InstanceService } from '../instances/instance.service';
import { InstanceBusyError, InstanceNotFoundError, InstanceStatusMismatchError } from '../instances/instance.errors';
import { HEALTH_TIMEOUT_S, UPDATE_STALE_MS } from '../instances/instance.rules';
import { HEALTH_INTERVAL_MS } from '../instances/instance-provisioning.service';
import type { ManifestService } from '../manifest/manifest.service';
import { updateFailed } from '../tasks/sources/update-failed.source';
import {
  TEST_APP,
  cleanUp,
  createCompany,
  disconnect,
  ensureApp,
  newPrefix,
  prisma,
} from '../test-support/company-provisioning';
import { ProviderMock, mockProvisioner, registryOf, unreachableReleases } from '../test-support/provider-mock';
import { InstanceUpdateService } from './instance-update.service';
import { NoVersionKnownError, ReleaseSourceError, UnknownVersionError, UpdateFailedUnconfirmedError, UpdateNotNeededError, UpdateRunningError } from './instance-update.errors';
import { ReleaseCheckService } from './release-check.service';
import { UpdateScheduleService } from './update-schedule.service';

/**
 * Der Instanz-Updater gegen eine ECHTE Datenbank, mit Attrappe des Anbieters und des Sicherungsdienstes.
 *
 * Geprüft wird, was zugesagt ist: die Sicherung steht VOR dem Ausrollen (scheitert sie, bleibt alles, wie es war),
 * ein zweiter Aufruf bekommt 409, bei gescheiterter Gesundheitsprüfung kommt der alte Stand zurück und eine Aufgabe
 * entsteht, die Automatik arbeitet nacheinander und hält nach dem ersten Fehlschlag an.
 */
jest.setTimeout(60_000);

const PREFIX = newPrefix('updater');
const ACTOR = { userId: null, name: 'sam' };
const SOURCE = { ip: '203.0.113.9', userAgent: 'Jest-Integration' };
const ATTEMPTS = Math.ceil((HEALTH_TIMEOUT_S * 1000) / HEALTH_INTERVAL_MS);
const noWait = async () => undefined;
const instanceContract = new InstanceContractService(new ConfigService({ CONTROL_INSTANCE_BASE_DOMAIN: 'example.com' }));
const audit = new AuditService(prisma);

/** Sicherungsdienst-Attrappe: hält die Reihenfolge fest und lässt Auftrag oder Auslösen scheitern. */
class FakeBackups {
  events: string[] = [];
  triggerFails = false;
  jobStatus: 'succeeded' | 'failed' = 'succeeded';

  async trigger(instanceId: string): Promise<{ jobId: string }> {
    this.events.push(`backup:${instanceId}`);
    if (this.triggerFails) throw new Error('Der Sicherungsplan der Instanz ist unvollständig');
    return { jobId: 'job-12345678' };
  }

  async job() {
    return {
      id: 'job-12345678',
      kind: 'backup' as const,
      status: this.jobStatus,
      startedAt: null,
      finishedAt: null,
      message: this.jobStatus === 'failed' ? 'pg_dump: Verbindung abgelehnt' : null,
      result: this.jobStatus === 'succeeded' ? { objectKey: 'si/instances/x/vor-update.dump.age' } : null,
    };
  }
}

function build(healthy: (host: string, calls: number) => boolean = () => true) {
  const mock = new ProviderMock();
  const backups = new FakeBackups();
  const hostCalls = new Map<string, number>();
  const service = new InstanceUpdateService(
    prisma,
    audit,
    registryOf(mockProvisioner(mock)),
    backups as unknown as InstanceBackupService,
    instanceContract,
    noWait,
    async (host) => {
      const calls = (hostCalls.get(host) ?? 0) + 1;
      hostCalls.set(host, calls);
      return healthy(host, calls);
    },
  );
  // Reihenfolge Sicherung → Ausrollen in einer Liste.
  const originalSet = mock.setVersion.bind(mock);
  mock.setVersion = async (uuid, version) => {
    backups.events.push(`deploy:${version ?? 'standard'}`);
    return originalSet(uuid, version);
  };
  return { mock, backups, service };
}

async function addInstance(
  mock: ProviderMock,
  store: { subdomain?: string; status?: 'active' | 'paused' | 'archived' | 'stopped'; deployedVersion?: string | null; updateState?: 'idle' | 'running' | 'failed'; updateStartedAt?: Date } = {},
) {
  const company = await createCompany(PREFIX);
  const subdomain = store.subdomain ?? `up-${randomUUID().slice(0, 8)}`;
  const application = mock.setUp(`instance-${subdomain}`, `${subdomain}.example.com`);
  const instance = await prisma.instance.create({
    data: {
      subscriptionId: company.subscriptionId,
      subdomain,
      status: store.status ?? 'active',
      providerRef: application.uuid,
      deployedVersion: store.deployedVersion ?? null,
      updateState: store.updateState ?? 'idle',
      updateStartedAt: store.updateStartedAt ?? null,
    },
  });
  return { company, instance, application };
}

const row = (id: string) => prisma.instance.findUniqueOrThrow({ where: { id } });
const audits = (id: string) => prisma.auditLog.findMany({ where: { objectId: id }, orderBy: { timestamp: 'asc' } });

async function setApp(data: { latestVersion?: string | null; autoUpdate?: boolean }) {
  const app = await ensureApp(TEST_APP);
  await prisma.app.update({ where: { id: app.id }, data });
  return app;
}

beforeEach(async () => {
  await setApp({ latestVersion: 'v1.1.0', autoUpdate: false });
});

afterAll(async () => {
  await setApp({ latestVersion: null, autoUpdate: false });
  await cleanUp(PREFIX);
  await disconnect();
});

describe('Update einer Instanz', () => {
  it('sichert zuerst, rollt dann auf den neuen Tag aus und pinnt die Instanz', async () => {
    const { mock, backups, service } = build();
    const { instance, application } = await addInstance(mock);

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('success');

    expect(backups.events).toEqual([`backup:${instance.id}`, 'deploy:v1.1.0']);
    expect(mock.versions.get(application.uuid)).toBe('v1.1.0');
    expect(await row(instance.id)).toMatchObject({ deployedVersion: 'v1.1.0', updateState: 'idle', updateMessage: null });
    const trail = await audits(instance.id);
    expect(trail.map((a) => a.action)).toEqual(expect.arrayContaining(['instance.update.started', 'instance.update.success']));
    expect(trail.find((a) => a.action === 'instance.update.success')?.beforeValue).toMatchObject({ deployedVersion: null });
  });

  it('behält den Erfolg, wenn nur das Protokoll nach dem Ausrollen scheitert', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock);
    const real = audit.log.bind(audit);
    const spy = jest
      .spyOn(audit, 'log')
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('Protokoll nicht schreibbar'));
    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('success');
    spy.mockRestore();
    expect(await row(instance.id)).toMatchObject({ deployedVersion: 'v1.1.0', updateState: 'idle' });
  });

  it('meldet ein hängengebliebenes „läuft“ als Aufgabe „Update fehlgeschlagen“', async () => {
    const { mock } = build();
    const { company } = await addInstance(mock, { updateState: 'running', updateStartedAt: new Date(Date.now() - UPDATE_STALE_MS - 60_000) });
    const tasks = await updateFailed.collect({ prisma, todayDay: '2026-12-06', now: new Date(), since: '2026-12-01', limit: 500, priceTables: new Map(), outbox: [] });
    expect(tasks.tasks.filter((t) => t.company?.id === company.id)).toHaveLength(1);
  });

  it('bricht ab, wenn der Sicherungsauftrag scheitert — ohne Änderung an der Anwendung', async () => {
    const { mock, backups, service } = build();
    backups.jobStatus = 'failed';
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');

    expect(mock.versionsSet).toEqual([]);
    expect(mock.calls).not.toContain('startDeploy');
    const after = await row(instance.id);
    expect(after).toMatchObject({ deployedVersion: 'v1.0.0', updateState: 'failed' });
    expect(after.updateMessage).toContain('nicht verändert');
    expect(after.updateMessage).toContain('pg_dump');
  });

  it('bricht ab, wenn die Sicherung gar nicht erst ausgelöst werden kann (z. B. kein Plan im Manifest)', async () => {
    const { mock, backups, service } = build();
    backups.triggerFails = true;
    const { instance } = await addInstance(mock);

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');

    expect(mock.versionsSet).toEqual([]);
    expect((await row(instance.id)).updateState).toBe('failed');
    const failure = (await audits(instance.id)).find((a) => a.action === 'instance.update.failure');
    expect(failure?.afterValue).toMatchObject({ rolledBack: false });
  });

  it('rollt bei gescheiterter Gesundheitsprüfung den alten Stand aus und legt die Aufgabe „Update fehlgeschlagen" an', async () => {
    // Erste Prüfrunde (nach dem Update) scheitert ganz, die Prüfung nach dem Rückweg besteht.
    const { mock, backups, service } = build((_host, calls) => calls > ATTEMPTS);
    const { instance, application, company } = await addInstance(mock, { deployedVersion: 'v1.0.0' });

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');

    expect(mock.versionsSet.map((v) => v.version)).toEqual(['v1.1.0', 'v1.0.0']);
    expect(mock.versions.get(application.uuid)).toBe('v1.0.0');
    expect(backups.events[0]).toBe(`backup:${instance.id}`);
    const after = await row(instance.id);
    expect(after).toMatchObject({ deployedVersion: 'v1.0.0', updateState: 'failed' });
    expect(after.updateMessage).toContain('Die Instanz läuft wieder auf v1.0.0');
    expect(after.updateMessage).toContain('si/instances/x/vor-update.dump.age');
    expect(after.updateMessage).toContain('Auf Sicherung zurücksetzen');

    const failure = (await audits(instance.id)).find((a) => a.action === 'instance.update.failure');
    expect(failure?.afterValue).toMatchObject({ rolledBack: true, targetVersion: 'v1.1.0' });

    const tasks = await updateFailed.collect({ prisma, todayDay: '2026-12-06', now: new Date(), since: '2026-12-01', limit: 500, priceTables: new Map(), outbox: [] });
    const ours = tasks.tasks.filter((t) => t.company?.id === company.id);
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({ kind: 'update_failed', title: expect.stringContaining('Update von') });
    expect(ours[0]?.reason).toContain('si/instances/x/vor-update.dump.age');
  });

  it('rollt zurück, wenn das Ausrollen selbst scheitert, und geht für eine Instanz ohne Pin auf den Standard-Branch', async () => {
    const { mock, service } = build();
    mock.deployOutcomes.push('failed', 'finished');
    const { instance, application } = await addInstance(mock);

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');

    expect(mock.versionsSet.map((v) => v.version)).toEqual(['v1.1.0', null]);
    expect(mock.versions.get(application.uuid)).toBeNull();
    const after = await row(instance.id);
    expect(after.deployedVersion).toBeNull();
    expect(after.updateMessage).toContain('Die Instanz läuft wieder auf dem Standard-Branch');
  });

  it('meldet einen gescheiterten Rückweg deutlich', async () => {
    const { mock, service } = build(() => false);
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');

    expect((await row(instance.id)).updateMessage).toContain('NICHT gelungen');
  });

  it('ändert am Ende nur die EIGENE Sperre', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });
    // Eine andere Sperre (anderer Stempel) übernimmt, während unser Lauf noch arbeitet.
    const foreign = new Date(Date.now() + 10_000);
    const original = mock.setVersion.bind(mock);
    mock.setVersion = async (uuid, version) => {
      await prisma.instance.update({ where: { id: instance.id }, data: { updateStartedAt: foreign } });
      return original(uuid, version);
    };
    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');
    expect(await row(instance.id)).toMatchObject({ updateState: 'running', deployedVersion: 'v1.0.0' });
    const unclear = (await audits(instance.id)).find((a) => a.action === 'instance.update_unclear');
    expect(unclear?.beforeValue).toMatchObject({ deployedVersion: 'v1.0.0' });
    expect(unclear?.afterValue).toMatchObject({ targetVersion: 'v1.1.0' });
  });

  it('beansprucht keine Instanz, deren Anbieterkennung sich zwischen Lesen und Anspruch geändert hat', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });
    // Der Anspruch (updateMany) läuft nach dem Lesen: die Kennung wechselt genau dazwischen.
    const real = prisma.instance.updateMany.bind(prisma.instance) as (a: unknown) => Promise<unknown>;
    const spy = jest.spyOn(prisma.instance, 'updateMany').mockImplementationOnce((async (args: unknown) => {
      await prisma.instance.update({ where: { id: instance.id }, data: { providerRef: 'andere-kennung' } });
      return real(args);
    }) as never);
    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE)).rejects.toBeInstanceOf(UpdateRunningError);
    spy.mockRestore();
    expect(mock.versionsSet).toEqual([]);
    expect((await row(instance.id)).updateState).toBe('idle');
  });

  it('verlangt nach einem gescheiterten Update eine ausdrückliche Bestätigung', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0', updateState: 'failed' });
    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE)).rejects.toBeInstanceOf(UpdateFailedUnconfirmedError);
    expect(mock.calls).toEqual([]);
    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE, true)).resolves.toMatchObject({ state: 'running' });
    for (let i = 0; i < 100 && (await row(instance.id)).updateState === 'running'; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(await row(instance.id)).toMatchObject({ updateState: 'idle', deployedVersion: 'v1.1.0' });
  });

  it('rollt nicht aus, wenn die Instanz während der Sicherung gestoppt wurde', async () => {
    const { mock, backups, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });
    const trigger = backups.trigger.bind(backups);
    backups.trigger = async (id: string) => {
      await prisma.instance.update({ where: { id: instance.id }, data: { status: 'stopped' } });
      return trigger(id);
    };
    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');
    expect(mock.versionsSet).toEqual([]);
    expect((await row(instance.id)).updateMessage).toContain('nicht mehr aktiv');
  });

  it('startet nach einem Stopp während des Ausrollens den alten Stand nicht wieder', async () => {
    const { mock, service } = build(() => false);
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });
    const set = mock.setVersion.bind(mock);
    mock.setVersion = async (uuid, version) => {
      await set(uuid, version);
      await prisma.instance.update({ where: { id: instance.id }, data: { status: 'stopped' } });
    };
    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('failed');
    // Nur das Ausrollen des neuen Tags; der Rückweg fasst den Anbieter nicht an.
    expect(mock.versionsSet).toHaveLength(1);
  });

  it('lehnt Archivieren ab, solange ein Update oder eine Übernahme läuft', async () => {
    const { mock } = build();
    const { instance } = await addInstance(mock, { updateState: 'running', updateStartedAt: new Date() });
    const instances = new InstanceService(prisma, audit, {} as never, {} as never, {} as never, {} as never, undefined, unreachableReleases as never);
    await expect(instances.archive(instance.subscriptionId, ACTOR)).rejects.toBeInstanceOf(InstanceBusyError);
    await prisma.instance.update({ where: { id: instance.id }, data: { updateState: 'idle', updateStartedAt: null, adoptingSince: new Date() } });
    await expect(instances.archive(instance.subscriptionId, ACTOR)).rejects.toBeInstanceOf(InstanceBusyError);
  });

  it('startet kein Update, solange eine Übernahme einer Wiederherstellung läuft', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });
    await prisma.instance.update({ where: { id: instance.id }, data: { adoptingSince: new Date() } });
    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE)).rejects.toBeInstanceOf(UpdateRunningError);
    expect(mock.calls).toEqual([]);
  });

  it('lehnt beim Anlegen eine Version ab, die es als Release-Tag nicht gibt', async () => {
    const { mock } = build();
    const { instance } = await addInstance(mock);
    // Die Bestandsprüfung kommt vor der Versionsprüfung: die Instanz gilt hier als gelöscht.
    await prisma.instance.update({ where: { id: instance.id }, data: { deletedAt: new Date() } });
    const releases = { check: jest.fn().mockResolvedValue({ versions: ['v1.1.0', 'v1.0.0'], latest: 'v1.1.0', checkedAt: '' }) };
    const instances = new InstanceService(prisma, audit, {} as never, {} as never, {} as never, {} as never, undefined, releases as never);
    await expect(instances.create(instance.subscriptionId, 'neu', ACTOR, undefined, undefined, 'v9.9.9')).rejects.toBeInstanceOf(UnknownVersionError);
    await expect(instances.create(instance.subscriptionId, 'neu', ACTOR, undefined, undefined, 'v1.0.0')).rejects.not.toBeInstanceOf(UnknownVersionError);
  });

  it('gibt die Sperre frei, wenn das Protokoll beim Start scheitert', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.0.0' });
    const spy = jest.spyOn(audit, 'log').mockRejectedValueOnce(new Error('Protokoll nicht schreibbar'));
    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE)).rejects.toThrow('Protokoll');
    spy.mockRestore();
    expect((await row(instance.id)).updateState).toBe('idle');
  });

  it('lässt den zweiten Aufruf während des Laufs mit 409 abblitzen (Sperre je Instanz)', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { updateState: 'running', updateStartedAt: new Date() });

    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE)).rejects.toBeInstanceOf(UpdateRunningError);
    await expect(service.start(instance.subscriptionId, ACTOR, SOURCE)).rejects.toMatchObject({ status: 409 });
    expect(mock.calls).toEqual([]);
  });

  it('lässt bei zwei GLEICHZEITIGEN Aufrufen genau einen durch', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock);

    const results = await Promise.allSettled([
      service.runNow(instance.subscriptionId, ACTOR),
      service.runNow(instance.subscriptionId, ACTOR),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    // Der zweite sieht entweder die Sperre oder schon die neue Version.
    expect([UpdateRunningError, UpdateNotNeededError].some((e) => rejected.reason instanceof e)).toBe(true);
    expect(mock.versionsSet).toHaveLength(1);
  });

  it('übernimmt eine verwaiste Sperre nach zwei Stunden', async () => {
    const { mock, service } = build();
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const { instance } = await addInstance(mock, { updateState: 'running', updateStartedAt: old });

    await expect(service.runNow(instance.subscriptionId, ACTOR)).resolves.toBe('success');
  });

  it('fasst pausierte, archivierte und unbekannte Instanzen nicht an', async () => {
    const { mock, service } = build();
    const paused = await addInstance(mock, { status: 'paused' });
    const archived = await addInstance(mock, { status: 'archived' });

    await expect(service.runNow(paused.instance.subscriptionId, ACTOR)).rejects.toBeInstanceOf(InstanceStatusMismatchError);
    await expect(service.runNow(archived.instance.subscriptionId, ACTOR)).rejects.toBeInstanceOf(InstanceStatusMismatchError);
    await expect(service.runNow(randomUUID(), ACTOR)).rejects.toBeInstanceOf(InstanceNotFoundError);
    expect(mock.calls).toEqual([]);
  });

  it('verlangt eine bekannte Version und etwas, das neuer ist', async () => {
    const { mock, service } = build();
    const { instance } = await addInstance(mock, { deployedVersion: 'v1.1.0' });
    await expect(service.runNow(instance.subscriptionId, ACTOR)).rejects.toBeInstanceOf(UpdateNotNeededError);

    await setApp({ latestVersion: null });
    await expect(service.runNow(instance.subscriptionId, ACTOR)).rejects.toBeInstanceOf(NoVersionKnownError);
    expect(mock.calls).toEqual([]);
  });
});

describe('Automatik', () => {
  async function schedule(service: InstanceUpdateService, enabled = 'ja') {
    return new UpdateScheduleService(prisma, new ConfigService({ CONTROL_AUTO_UPDATE_ENABLED: enabled }), service);
  }

  it('aktualisiert nacheinander, hält nach dem ersten Fehlschlag an und lässt Übergangenes liegen', async () => {
    // Die Instanz „…-b" besteht die Gesundheitsprüfung nie.
    const { mock, backups, service } = build((host) => !host.startsWith('au-b-'));
    const tag = randomUUID().slice(0, 6);
    const a = await addInstance(mock, { subdomain: `au-a-${tag}` });
    const b = await addInstance(mock, { subdomain: `au-b-${tag}` });
    const c = await addInstance(mock, { subdomain: `au-c-${tag}` });
    const paused = await addInstance(mock, { subdomain: `au-0-${tag}`, status: 'paused' });
    const archived = await addInstance(mock, { subdomain: `au-1-${tag}`, status: 'archived' });
    const failedBefore = await addInstance(mock, { subdomain: `au-2-${tag}`, updateState: 'failed' });
    await setApp({ autoUpdate: true });

    const result = await (await schedule(service)).run();

    // Eindeutig nur für unsere Instanzen auswerten; andere Suiten teilen die Test-App.
    const ours = [a, b, c, paused, archived, failedBefore].map((i) => i.instance.id);
    const states = new Map((await prisma.instance.findMany({ where: { id: { in: ours } } })).map((i) => [i.id, i]));
    expect(states.get(a.instance.id)).toMatchObject({ deployedVersion: 'v1.1.0', updateState: 'idle' });
    expect(states.get(b.instance.id)).toMatchObject({ deployedVersion: null, updateState: 'failed' });
    // Nach dem Fehlschlag von b läuft für diese App nichts mehr: c bleibt unberührt.
    expect(states.get(c.instance.id)).toMatchObject({ deployedVersion: null, updateState: 'idle' });
    for (const skipped of [paused, archived, failedBefore]) {
      expect(states.get(skipped.instance.id)?.deployedVersion).toBeNull();
    }
    expect(result.stopped).toEqual([TEST_APP]);
    expect(result.failed).toBe(1);
    // Nacheinander: erst Sicherung und Ausrollen von a, dann b.
    const order = backups.events.filter((e) => e.startsWith('backup:')).map((e) => e.slice(7));
    expect(order.slice(0, 2)).toEqual([a.instance.id, b.instance.id]);
  });

  it('tut ohne Schalter der App nichts', async () => {
    const { mock, service } = build();
    await addInstance(mock);
    await setApp({ autoUpdate: false });
    const result = await (await schedule(service)).run();
    expect(result.apps).toBe(0);
    expect(mock.calls).toEqual([]);
  });

  it('läuft nachts nur mit CONTROL_AUTO_UPDATE_ENABLED=ja', async () => {
    const { service } = build();
    const off = await schedule(service, 'nein');
    const unset = new UpdateScheduleService(prisma, new ConfigService({}), service);
    const spyOff = jest.spyOn(off, 'run');
    const spyUnset = jest.spyOn(unset, 'run');
    await off.dailyRun();
    await unset.dailyRun();
    expect(spyOff).not.toHaveBeenCalled();
    expect(spyUnset).not.toHaveBeenCalled();
    const on = await schedule(service, 'ja');
    const spyOn = jest.spyOn(on, 'run').mockResolvedValue({ apps: 0, updated: 0, failed: 0, stopped: [] });
    await on.dailyRun();
    expect(spyOn).toHaveBeenCalledTimes(1);
  });
});

describe('Versionen ermitteln', () => {
  const SHA = '0123456789abcdef0123456789abcdef01234567';
  const manifestOf = (provisioning: Record<string, unknown>) =>
    ({ app: () => ({ provisioning }) }) as unknown as ManifestService;
  const withSource = {
    repository: 'https://github.com/org/app.git',
    composeSource: '',
    updates: { tagPattern: '^v\\d+\\.\\d+\\.\\d+$' },
  };

  function checker(manifest: ManifestService, lsRemote: (repository: string) => Promise<string>) {
    return new ReleaseCheckService(prisma, new InstanceContractService(new ConfigService({}), manifest), lsRemote);
  }

  it('hält die höchste Version ohne Vorabversionen fest', async () => {
    const asked: string[] = [];
    const service = checker(manifestOf(withSource), async (repository) => {
      asked.push(repository);
      return ['v1.0.0', 'v1.2.0', 'v1.10.0', 'v2.0.0-rc1'].map((t) => `${SHA}\trefs/tags/${t}`).join('\n');
    });
    const result = await service.check(TEST_APP);
    expect(asked).toEqual(['https://github.com/org/app.git']);
    expect(result).toMatchObject({ latest: 'v1.10.0', versions: ['v1.10.0', 'v1.2.0', 'v1.0.0'] });
    expect((await ensureApp(TEST_APP)).latestVersion).toBe('v1.10.0');
  });

  it('setzt die Version auf „unbekannt", wenn das Repository keine Tags hat', async () => {
    const result = await checker(manifestOf(withSource), async () => '').check(TEST_APP);
    expect(result).toMatchObject({ latest: null, versions: [] });
    expect((await ensureApp(TEST_APP)).latestVersion).toBeNull();
  });

  it('lässt beim Ausfall der Quelle den bisherigen Wert stehen und nennt keine Adresse', async () => {
    const service = checker(manifestOf(withSource), async () => {
      throw new Error('fatal: unable to access https://github.com/org/app.git/');
    });
    const error = await service.check(TEST_APP).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReleaseSourceError);
    expect((error as Error).message).not.toContain('github');
    expect((await ensureApp(TEST_APP)).latestVersion).toBe('v1.1.0');
  });

  it('nennt ein ungültiges Tag-Muster beim Namen und fragt nichts ab', async () => {
    const lsRemote = jest.fn();
    const broken = { ...withSource, updates: { tagPattern: '(' } };
    await expect(checker(manifestOf(broken), lsRemote).check(TEST_APP)).rejects.toThrow('Tag-Muster');
    expect(lsRemote).not.toHaveBeenCalled();
  });

  it('fragt keine Quelle ab, die kein öffentliches https-Repository ist', async () => {
    const lsRemote = jest.fn();
    const ssh = { ...withSource, repository: 'git@github.com:org/app.git' };
    await expect(checker(manifestOf(ssh), lsRemote).check(TEST_APP)).rejects.toBeInstanceOf(ReleaseSourceError);
    expect(lsRemote).not.toHaveBeenCalled();
  });

  it('nimmt als Quelle auch eine https-Adresse in composeSource', async () => {
    const lsRemote = jest.fn().mockResolvedValue('');
    const manifest = manifestOf({ ...withSource, repository: '', composeSource: 'https://github.com/org/compose.git' });
    await checker(manifest, lsRemote).check(TEST_APP);
    expect(lsRemote).toHaveBeenCalledWith('https://github.com/org/compose.git');
  });
});

describe('Nachrüsten des Instanz-Vertrags 2 beim Update', () => {
  const crypto = new CryptoService({ get: () => 'test-schluessel-mindestens-32-zeichen-lang-x' } as never);
  const config = new ConfigService({ CONTROL_INSTANCE_BASE_DOMAIN: 'example.com', CONTROL_APP_URL: 'https://verwaltung.example.com', CONTROL_ORGANISATION_IMMEDIATE: 'nein' });
  const contractOf = (version: 1 | 2) =>
    new InstanceContractService(config, { app: () => ({ provisioning: { ...PROVISIONING_PRESET, contract: version } }) } as never);
  const sync = (contract: InstanceContractService) =>
    new OrganisationSyncService(prisma, audit, crypto, config, contract, {} as never, async () => ({ ok: false, error: 'unreachable' }));

  async function setUp(version: 1 | 2, environment: Record<string, string>) {
    const contract = contractOf(version);
    const mock = new ProviderMock();
    const service = new InstanceUpdateService(
      prisma, audit, registryOf(mockProvisioner(mock)), new FakeBackups() as unknown as InstanceBackupService, contract, noWait, async () => true, crypto, sync(contract),
    );
    const { instance, company } = await addInstance(mock);
    await prisma.instance.update({ where: { id: instance.id }, data: { environmentEncrypted: crypto.encrypt(JSON.stringify(environment)) } });
    await prisma.app.update({ where: { slug: TEST_APP }, data: { contractCheckPassed: true } });
    const subscriptionId = (await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).subscriptionId;
    return { mock, service, instance, company, subscriptionId };
  }
  const waitFor = async (condition: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await condition()); i += 1) await new Promise((r) => setTimeout(r, 50));
  };
  // Die Übergabe wurde angestoßen: die Zeile existiert und der (hier unerreichbare) Abgleich ist vorgemerkt oder versucht.
  const deliveryTried = async (id: string) => {
    const row = await prisma.organisationSync.findUnique({ where: { instanceId: id } });
    return row !== null && (row.pullPending || row.pushPending || row.attempts > 0);
  };
  const envOf = async (id: string) => JSON.parse(crypto.decrypt((await prisma.instance.findUniqueOrThrow({ where: { id } })).environmentEncrypted as string)) as Record<string, string>;

  afterAll(() => prisma.app.update({ where: { slug: TEST_APP }, data: { contractCheckPassed: null } }));

  it('setzt einer Altinstanz die Variablen vor dem Ausrollen (verschlüsselt abgelegt und beim Anbieter) und merkt die Erstübergabe vor', async () => {
    const { mock, service, instance, subscriptionId } = await setUp(2, { APP_URL: 'https://x.example.com' });
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('success');
    const stored = await envOf(instance.id);
    expect(stored['APP_URL']).toBe('https://x.example.com');
    expect(stored['ORGANISATION_TOKEN']).toHaveLength(64);
    expect(stored['ORGANISATION_NOTIFY_URL']).toBe(`https://verwaltung.example.com/api/organisation/notice/${instance.id}`);
    const atProvider = mock.environment.get(instance.providerRef as string) ?? {};
    expect(atProvider['ORGANISATION_SIGNING_KEY']).toBe(stored['ORGANISATION_SIGNING_KEY']);
    expect(await deliveryTried(instance.id)).toBe(true);
  });

  it('gibt den Startstand nur beim ersten Ausstatten und schreibt beim zweiten Update nichts erneut', async () => {
    const { service, instance, subscriptionId } = await setUp(2, { APP_URL: 'https://x.example.com' });
    const before = (await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).deployedVersion;
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('success');
    expect(await deliveryTried(instance.id)).toBe(true);
    // Wieder ein Update möglich machen: Die Instanz steht auf dem alten Stand.
    await prisma.instance.update({ where: { id: instance.id }, data: { deployedVersion: before } });

    await prisma.organisationSync.update({ where: { instanceId: instance.id }, data: { pullPending: false, pushPending: false, attempts: 0, lastError: null, lastSent: {}, lastSyncedAt: new Date() } });
    const stored = await envOf(instance.id);
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('success');
    expect(await prisma.organisationSync.findUnique({ where: { instanceId: instance.id } })).toMatchObject({ pullPending: false, pushPending: false, attempts: 0 });
    expect(await envOf(instance.id)).toEqual(stored);
  });

  it('setzt vorhandene Variablen beim Anbieter erneut (idempotent) und lässt die abgelegten unverändert', async () => {
    const { mock, service, instance, subscriptionId } = await setUp(2, {});
    const present = {
      ORGANISATION_TOKEN: 'a'.repeat(64),
      ORGANISATION_SIGNING_KEY: 'b'.repeat(64),
      ORGANISATION_NOTIFY_URL: `https://verwaltung.example.com/api/organisation/notice/${instance.id}`,
    };
    await prisma.instance.update({ where: { id: instance.id }, data: { environmentEncrypted: crypto.encrypt(JSON.stringify(present)) } });
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('success');
    expect(await envOf(instance.id)).toEqual(present);
    expect(mock.environment.get(instance.providerRef as string)).toMatchObject(present);
  });

  it('heilt ein gescheitertes Setzen beim nächsten Versuch mit denselben Werten', async () => {
    const { mock, service, instance, subscriptionId } = await setUp(2, { APP_URL: 'https://x.example.com' });
    const original = mock.setEnvironmentVariable.bind(mock);
    mock.setEnvironmentVariable = async () => {
      throw new Error('Coolify nicht erreichbar');
    };
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('failed');
    const stored = await envOf(instance.id);
    // Die Werte sind abgelegt, auch wenn das Setzen scheiterte; der Anbieter hat sie nicht.
    expect(stored['ORGANISATION_TOKEN']).toHaveLength(64);
    expect(mock.environment.get(instance.providerRef as string)?.['ORGANISATION_TOKEN']).toBeUndefined();
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).updateState).toBe('failed');
    expect(await prisma.organisationSync.findUnique({ where: { instanceId: instance.id } })).toBeNull();

    mock.setEnvironmentVariable = original;
    expect(await service.start(subscriptionId, ACTOR, { ip: null, userAgent: null }, true)).toMatchObject({ state: 'running' });
    await waitFor(async () => (await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).updateState === 'idle');
    expect(await envOf(instance.id)).toMatchObject({ ORGANISATION_TOKEN: stored['ORGANISATION_TOKEN'], ORGANISATION_SIGNING_KEY: stored['ORGANISATION_SIGNING_KEY'] });
    expect(mock.environment.get(instance.providerRef as string)?.['ORGANISATION_TOKEN']).toBe(stored['ORGANISATION_TOKEN']);
    expect(await deliveryTried(instance.id)).toBe(true);
  });

  it('übergibt einer App ohne bestandene Prüfung nichts', async () => {
    const { mock, service, instance, subscriptionId } = await setUp(2, { APP_URL: 'https://x.example.com' });
    await prisma.app.update({ where: { slug: TEST_APP }, data: { contractCheckPassed: false } });
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('success');
    expect(await envOf(instance.id)).toEqual({ APP_URL: 'https://x.example.com' });
    expect(mock.environment.get(instance.providerRef as string)?.['ORGANISATION_TOKEN']).toBeUndefined();
  });

  it('tut bei einer App mit Vertrag 1 nichts', async () => {
    const { mock, service, instance, subscriptionId } = await setUp(1, { APP_URL: 'https://x.example.com' });
    expect(await service.runNow(subscriptionId, ACTOR)).toBe('success');
    expect(await envOf(instance.id)).toEqual({ APP_URL: 'https://x.example.com' });
    expect(mock.environment.get(instance.providerRef as string)?.['ORGANISATION_TOKEN']).toBeUndefined();
    expect(await prisma.organisationSync.findUnique({ where: { instanceId: instance.id } })).toBeNull();
  });
});
