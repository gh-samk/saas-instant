import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { datePlusDays, today } from '@saas-instant/shared';
import { AuditService } from '../audit/audit.service';
import { BackupAgentClient } from '../backup-settings/backup-agent.client';
import { BackupAgentUnavailableError } from '../backup-settings/backup-agent.errors';
import { BackupSettingsService } from '../backup-settings/backup-settings.service';
import { InstanceContractService } from './instance-contract.service';
import { CryptoService } from '../crypto/crypto.service';
import type { ManifestService } from '../manifest/manifest.service';
import { FakeBackupAgent } from '../test-support/fake-backup-agent';
import { captureLogs } from '../test-support/log-capture';
import {
  cleanUp,
  createCompany,
  disconnect,
  newPrefix,
  prisma,
  waitUntil,
} from '../test-support/company-provisioning';
import { BackupPlanService } from './backup-plan.service';
import type { PurgeService } from './purge.service';
import { BackupService } from './backup.service';
import { InstanceBackupService } from './instance-backup.service';
import { InstanceProvisioningService } from './instance-provisioning.service';
import { InstanceRestoreService, withSuffix, type RestoreView } from './instance-restore.service';
import {
  AdoptStateUnclearError,
  AdoptUndoFailedError,
  AdoptStopFailedError,
  AdoptSwapFailedError,
  BackupNotRestorableError,
  RestoreConfirmationError,
  RestoreInProgressError,
  RestoreNotAdoptableError,
} from './instance-restore.errors';
import { SubdomainTakenError } from './instance.errors';
import { InstanceService } from './instance.service';
import type { RestoreStartDto } from './dto/instance-backup.dto';
import { ProviderMock, mockProvisioner, registryOf, unreachableReleases } from '../test-support/provider-mock';

const ACTIVE = { isActive: () => true } as unknown as PurgeService;

/**
 * Sicherung und Wiederherstellung gegen eine ECHTE Datenbank, mit
 * Attrappe des Agents (node:http) und Attrappe von Coolify.
 *
 * Geprüft wird, was die Verwaltung zusagt: Meldeweg mit kind/objectKey,
 * Sicherungsplan ohne Geheimnisse, Wiederherstellung als NEUE Anwendung
 * (keine zweite Instanz-Zeile), der private Schlüssel nirgends gespeichert,
 * Übernahme atomar, die alte Instanz GESTOPPT und NICHTS gelöscht.
 */
jest.setTimeout(60_000);

const PREFIX = newPrefix('teilf-sicherung');
const ACTOR = { userId: null, name: 'sam' };
// Kein echtes Konto nötig: `userId` im Audit-Log darf leer sein.
const TEST_USER = { id: null as unknown as string, username: 'sam' };
const SOURCE = { ip: '203.0.113.9', userAgent: 'Jest-Integration' };
const AGENT_SECRET = 'agent-secret-0123456789abcdef0123456789abcdef';
const AGE_IDENTITY = 'AGE-SECRET-KEY-1ZYXWVUTSRQPNMLKJHGFEDCBA9876543210ZYXWVUTSRQPNMLKJHG';
const OLD_TOKENS = { metrics: 'alt-metrics-token-1234567890', setup: 'alt-setup-token-1234567890' };

const config = new ConfigService({
  CONTROL_INSTANCE_BASE_DOMAIN: 'example.com',
  CONTROL_INSTANCE_SMTP_HOST: 'mail.example.com',
  CONTROL_INSTANCE_SMTP_USER: 'noreply@example.com',
  CONTROL_INSTANCE_SMTP_PASS: 'attrappe-passwort',
  CONTROL_INSTANCE_SMTP_FROM: 'Mein Produkt <noreply@example.com>',
});
const instanceContract = new InstanceContractService(config);
const audit = new AuditService(prisma);
const crypto = new CryptoService({
  get: () => 'test-schluessel-mindestens-32-zeichen-lang-x',
} as never);
const provisioning = {
  backup: {
    dbServiceName: 'db',
    dbName: 'app',
    dbUser: 'app',
    uploadsService: 'app',
    uploadsPath: '/app/uploads',
    composeProjectPattern: 'proj-{applicationId}',
  },
};
const manifest = { provisioning, app: () => ({ provisioning }) } as unknown as ManifestService;

let agent: FakeBackupAgent;
let agentUrl: string;

function suffix(): string {
  return randomUUID().slice(0, 8);
}

function build(use: ManifestService = manifest) {
  const mock = new ProviderMock();
  const provisioner = registryOf(mockProvisioner(mock));
  const noWait = async () => undefined;
  const provisioning = new InstanceProvisioningService(
    prisma,
    audit,
    instanceContract,
    provisioner,
    noWait,
    async () => true,
    crypto,
  );
  const instances = new InstanceService(prisma, audit, crypto, instanceContract, provisioning, provisioner, undefined, unreachableReleases as never);
  const client = new BackupAgentClient(
    new ConfigService({ BACKUP_AGENT_URL: agentUrl, BACKUP_AGENT_SECRET: AGENT_SECRET }),
  );
  const restores = new InstanceRestoreService(
    prisma,
    audit,
    instanceContract,
    provisioner,
    noWait,
    async () => true,
    crypto,
    instances,
    client,
    use,
  );
  const backups = new InstanceBackupService(prisma, audit, client, use);
  return { mock, restores, backups, client };
}

/** Eine aktive Instanz mit alter Anwendung und einer gemeldeten Sicherung. */
async function withInstanceAndBackup(mock: ProviderMock) {
  const company = await createCompany(PREFIX);
  const subdomain = `rs-${suffix()}`;
  const old = mock.setUp(`instanz-${subdomain}`, `${subdomain}.example.com`);
  const instance = await prisma.instance.create({
    data: {
      subscriptionId: company.subscriptionId,
      subdomain,
      status: 'active',
      providerRef: old.uuid,
      metricsTokenEncrypted: crypto.encrypt(OLD_TOKENS.metrics),
      setupTokenEncrypted: crypto.encrypt(OLD_TOKENS.setup),
    },
  });
  const objectKey = `si/instances/${subdomain}/2026-11-14T023000Z.dump.age`;
  await new BackupService(prisma, audit).report(
    { subdomain, kind: 'instance', date: today(), sizeBytes: 12345, objectKey, sha256: 'b'.repeat(64), uploadsSha256: 'c'.repeat(64) },
    null,
  );
  const backup = await prisma.backup.findFirstOrThrow({ where: { instanceId: instance.id } });
  return { company, instance, old, objectKey, backup };
}

function dto(backupId: string, instanceName: string, extra: Partial<RestoreStartDto> = {}): RestoreStartDto {
  return {
    backupId,
    newSubdomain: `rs-neu-${suffix()}`,
    ageIdentity: AGE_IDENTITY,
    confirmName: instanceName,
    ...extra,
  } as RestoreStartDto;
}

async function wipe(): Promise<void> {
  // Der Name ist verschlüsselt: im Speicher auswählen.
  const all = await prisma.instance.findMany({
    select: { id: true, subscription: { select: { company: { select: { name: true } } } } },
  });
  const ours = all.filter((i) => i.subscription.company.name.startsWith('teilf-sicherung'));
  await prisma.instanceRestore.deleteMany({ where: { instanceId: { in: ours.map((i) => i.id) } } });
  await cleanUp('teilf-sicherung');
}

beforeAll(async () => {
  agent = new FakeBackupAgent(AGENT_SECRET);
  agentUrl = await agent.start();
  await wipe();
});

afterAll(async () => {
  await agent.stop();
  await prisma.backupTarget.deleteMany({});
  await wipe();
  await disconnect();
});

describe('Sicherungsziel (Einstellungen) gegen die echte Datenbank', () => {
  it('speichert nur Metadaten, vermerkt den Test und lässt keine Geheimnisse zurück', async () => {
    await prisma.backupTarget.deleteMany({});
    const client = new BackupAgentClient(
      new ConfigService({ BACKUP_AGENT_URL: agentUrl, BACKUP_AGENT_SECRET: AGENT_SECRET }),
    );
    const settings = new BackupSettingsService(prisma, audit, client);
    const logs = captureLogs();
    try {
      const before = await settings.get();
      expect(before.target).toBeNull();

      agent.putTargetReply = { ok: true, ageRecipient: 'age1abc', ageIdentity: AGE_IDENTITY };
      const dtoBody = {
        type: 's3',
        schedule: 'twice_daily',
        retentionDays: 45,
        objectLock: true,
        s3: {
          endpoint: 'https://s3.example.com',
          region: 'eu-central-1',
          bucket: 'sicherung',
          prefix: 'si',
          pathStyle: true,
          accessKeyId: 'GEHEIME-KENNUNG-XYZ',
          secretAccessKey: 'GEHEIMER-SCHLUESSEL-XYZ',
        },
      };
      const saved = await settings.update(dtoBody as never, TEST_USER, SOURCE);
      expect(saved.ageIdentity).toBe(AGE_IDENTITY);
      const tested = await settings.test(TEST_USER, SOURCE);
      expect(tested.ok).toBe(true);

      const row = await prisma.backupTarget.findUniqueOrThrow({ where: { id: 'singleton' } });
      expect(row).toMatchObject({
        type: 's3',
        endpoint: 'https://s3.example.com',
        bucket: 'sicherung',
        schedule: 'twice_daily',
        retentionDays: 45,
        lastTestOk: true,
      });
      expect(row.lastTestAt).not.toBeNull();
      const audits = await prisma.auditLog.findMany({
        where: { action: { in: ['backup.target_updated', 'backup.target_tested'] } },
      });
      expect(audits.map((a) => a.action).sort()).toEqual(['backup.target_tested', 'backup.target_updated']);
      const everything = JSON.stringify({ row, audits, logs: logs.lines, get: await settings.get() });
      for (const secret of ['GEHEIME-KENNUNG-XYZ', 'GEHEIMER-SCHLUESSEL-XYZ', AGE_IDENTITY]) {
        expect(everything).not.toContain(secret);
      }
    } finally {
      logs.restore();
      agent.putTargetReply = { ok: true, ageRecipient: 'age1testempfaenger' };
    }
  });
});

describe('Meldeweg und Sicherungsplan', () => {
  it('speichert kind, objectKey und sha256; control/invoices stehen nur im Audit-Log', async () => {
    const { mock } = build();
    const { backup, objectKey, instance } = await withInstanceAndBackup(mock);
    expect(backup).toMatchObject({ kind: 'instance', objectKey, sha256: 'b'.repeat(64), uploadsSha256: 'c'.repeat(64), status: 'ok', verifiedAt: null });

    const service = new BackupService(prisma, audit);
    await service.report({ kind: 'control', date: today(), sizeBytes: 5, objectKey: 'si/control/x.dump.age' }, null);
    await service.report({ kind: 'invoices', date: today(), sizeBytes: 6, objectKey: 'si/invoices/2026/x.tar.age' }, null);
    expect(await prisma.backup.count({ where: { instanceId: instance.id } })).toBe(1);
    const reports = await prisma.auditLog.findMany({ where: { action: 'backup.reported' } });
    const kinds = reports.map((r) => (r.afterValue as { kind?: string } | null)?.kind);
    expect(kinds).toEqual(expect.arrayContaining(['control', 'invoices']));
  });

  it('der Plan nennt aktive Instanzen mit Compose-Projekt und ohne Geheimnisse', async () => {
    const { mock } = build();
    const { instance, old } = await withInstanceAndBackup(mock);
    const plan = await new BackupPlanService(prisma, manifest, ACTIVE).plan();
    const entry = plan.find((p) => p.subdomain === instance.subdomain);
    expect(entry).toEqual({
      subdomain: instance.subdomain,
      composeProject: `proj-${old.uuid}`,
      dbService: 'db',
      dbName: 'app',
      dbUser: 'app',
      uploadsService: 'app',
      uploadsPath: '/app/uploads',
    });
    expect(JSON.stringify(plan)).not.toMatch(/token|passwor|secret/i);
    const none = await new BackupPlanService(prisma, { provisioning: { backup: null }, app: () => ({ provisioning: { backup: null } }) } as never, ACTIVE).plan();
    expect(none).toEqual([]);
  });

  it('die Antwort des Plans trägt die Aufbewahrungsfrist (Manifest, sonst 8) und die Instanzen', async () => {
    const { mock } = build();
    const { instance } = await withInstanceAndBackup(mock);
    const withYears = { ...manifest, admin: { billing: { retentionYears: 10 } } } as never;
    const answer = await new BackupPlanService(prisma, withYears, ACTIVE).response();
    expect(answer.retentionYears).toBe(10);
    expect(Array.isArray(answer.instances)).toBe(true);
    expect(answer.instances.map((p) => p.subdomain)).toContain(instance.subdomain);

    const standard = { ...manifest, admin: { billing: { retentionYears: null } } } as never;
    expect((await new BackupPlanService(prisma, standard, ACTIVE).response()).retentionYears).toBe(8);
  });
});

describe('Sicherung jetzt, Liste, Prüfung', () => {
  it('stößt den Auftrag an, zeigt die Liste und vermerkt eine gelungene Prüfung', async () => {
    const { mock, backups } = build();
    const { instance, backup, objectKey } = await withInstanceAndBackup(mock);

    const list = await backups.list(instance.id, true);
    expect(list.backups).toHaveLength(1);
    expect(list.backups[0]).toMatchObject({ id: backup.id, objectKey, restorable: true, verified: false });
    expect(list.agent?.available).toBe(true);

    const { jobId } = await backups.trigger(instance.id, ACTOR, SOURCE);
    const sent = agent.jobBodies('backup').at(-1) as { instance: Record<string, unknown> };
    expect(sent.instance).toMatchObject({ subdomain: instance.subdomain, dbService: 'db', dbName: 'app' });
    const job = await backups.job(instance.id, jobId);
    expect(job).toMatchObject({ id: jobId, kind: 'backup' });

    const verify = await backups.verify(instance.id, backup.id, ACTOR, SOURCE);
    // Der Agent meldet beim Prüfauftrag den Schlüssel mit.
    agent.jobs.get(verify.jobId)!['result'] = { objectKey, sizeBytes: 12345, sha256: 'b'.repeat(64) };
    await backups.job(instance.id, verify.jobId, backup.id); // running
    await backups.job(instance.id, verify.jobId, backup.id); // succeeded
    const after = await prisma.backup.findUniqueOrThrow({ where: { id: backup.id } });
    expect(after.verifiedAt).not.toBeNull();
    const triggered = await prisma.auditLog.count({ where: { action: 'backup.job_triggered', objectId: { in: [instance.id, backup.id] } } });
    expect(triggered).toBe(2);
  });

  it('eine Prüfung mit FREMDEM Objektschlüssel vermerkt nichts', async () => {
    const { mock, backups } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    const verify = await backups.verify(instance.id, backup.id, ACTOR, SOURCE);
    agent.jobs.get(verify.jobId)!['result'] = { objectKey: 'si/instances/anderer/x.dump.age' };
    await backups.job(instance.id, verify.jobId, backup.id);
    await backups.job(instance.id, verify.jobId, backup.id);
    const after = await prisma.backup.findUniqueOrThrow({ where: { id: backup.id } });
    expect(after.verifiedAt).toBeNull();
  });

  it('meldet einen nicht erreichbaren Agent mit 503 und ändert nichts', async () => {
    const { mock } = build();
    const { instance } = await withInstanceAndBackup(mock);
    const dead = new BackupAgentClient(
      new ConfigService({ BACKUP_AGENT_URL: 'http://127.0.0.1:9', BACKUP_AGENT_SECRET: AGENT_SECRET }),
    );
    const backups = new InstanceBackupService(prisma, audit, dead, manifest);
    const error = await backups.trigger(instance.id, ACTOR, SOURCE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackupAgentUnavailableError);
    // Die Liste bleibt lesbar, auch mit Agent-Teil.
    const list = await backups.list(instance.id, true);
    expect(list.agent).toEqual({ available: false, items: [] });
  });
});

describe('Wiederherstellung als NEUE Instanz', () => {
  it('legt eine neue Anwendung an, spielt per Agent ein und endet auf „ready" — ohne Schlüssel zu speichern', async () => {
    const { mock, restores } = build();
    const { instance, backup, objectKey, company } = await withInstanceAndBackup(mock);
    const input = dto(backup.id, instance.subdomain);
    const logs = captureLogs();
    let started!: RestoreView;
    try {
      started = await restores.start(instance.id, input, ACTOR, SOURCE);
      expect(started.status).toBe('provisioning');
      await waitUntil(
        async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'ready',
        'Wiederherstellung bereit',
      );
    } finally {
      logs.restore();
    }

    const row = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } });
    expect(row).toMatchObject({ instanceId: instance.id, backupId: backup.id, newSubdomain: input.newSubdomain });
    expect(row.providerRef).toMatch(/^attrappe-app-/);

    // Der Agent bekam genau den Auftrag mit Schlüssel, Objekt und Ziel-Stapel ...
    const job = agent.jobBodies('restore').at(-1) as Record<string, unknown>;
    // und den bei der Sicherung gemeldeten Prüfsummen (Dump und Uploads) (der Agent belegt damit die Echtheit) ...
    expect(job).toMatchObject({
      objectKey,
      sha256: 'b'.repeat(64),
      uploadsSha256: 'c'.repeat(64),
      ageIdentity: AGE_IDENTITY,
      target: { subdomain: input.newSubdomain, composeProject: `proj-${row.providerRef}`, dbName: 'app' },
    });
    // ... NUR NEUE Coolify-Anwendung, keine zweite Instanz-Zeile, alte unberührt.
    expect(mock.calls.filter((c) => c === 'createApplication')).toHaveLength(1);
    expect(mock.stopped).toHaveLength(0);
    expect(await prisma.instance.count({ where: { subscriptionId: company.subscriptionId } })).toBe(1);
    const untouched = await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } });
    expect(untouched).toMatchObject({ subdomain: instance.subdomain, status: 'active', providerRef: instance.providerRef });
    // Die neue Anwendung bekam dieselben Geheimnisse wie die alte (Übernahme ohne Umschlüsseln).
    const env = mock.environment.get(row.providerRef as string) ?? {};
    expect(env['METRICS_TOKEN']).toBe(OLD_TOKENS.metrics);
    expect(env['SETUP_TOKEN']).toBe(OLD_TOKENS.setup);

    // Der private Schlüssel steht nirgends: Antwort, Zeile, Audit, Log.
    const audits = await prisma.auditLog.findMany({ where: { objectId: instance.id } });
    expect(audits.map((a) => a.action)).toContain('instance.restore_started');
    const everything = JSON.stringify({ started, row, audits, logs: logs.lines });
    expect(everything).not.toContain(AGE_IDENTITY);
    expect(everything).not.toContain(OLD_TOKENS.metrics);
    expect(row.message).not.toMatch(/AGE-SECRET/);
  });

  it('nimmt ohne Angaben die jüngste Sicherung und die Zwischenadresse <subdomain>-r<Datum> („auf letzte Nacht zurücksetzen")', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    // Eine ältere Sicherung daneben: die jüngste gewinnt.
    await new BackupService(prisma, audit).report(
      { subdomain: instance.subdomain, kind: 'instance', date: datePlusDays(today(), -3), sizeBytes: 1, objectKey: `si/instances/${instance.subdomain}/alt.dump.age`, sha256: 'd'.repeat(64) },
      null,
    );

    const started = await restores.start(
      instance.id,
      { ageIdentity: AGE_IDENTITY, confirmName: instance.subdomain } as RestoreStartDto,
      ACTOR,
      SOURCE,
    );

    expect(started.backupId).toBe(backup.id);
    expect(started.newSubdomain).toMatch(new RegExp(`^${instance.subdomain}-r${today().replace(/-/g, '')}\\d{6}$`));
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'ready',
      'Wiederherstellung bereit (Vorgaben)',
    );
    // Die Umgebung kennt schon die Original-Adresse, die Domain ist die Zwischenadresse.
    const created = mock.applicationsList.find((a) => a.name.endsWith(started.newSubdomain));
    expect(created?.domains).toEqual([`${started.newSubdomain}.example.com`]);
    expect(mock.environment.get(created?.uuid as string)?.['APP_URL']).toBe(`https://${instance.subdomain}.example.com`);
  });

  it('erlaubt zwei Zurücksetzungen am selben Tag: die Zwischenadresse ist jedes Mal eine andere', async () => {
    const { mock, restores } = build();
    const { instance } = await withInstanceAndBackup(mock);
    const body = { ageIdentity: AGE_IDENTITY, confirmName: instance.subdomain } as RestoreStartDto;
    const first = await restores.start(instance.id, body, ACTOR, SOURCE);
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: first.id } })).status === 'ready',
      'erste Wiederherstellung bereit',
    );
    // Nur die Uhr springt (zwei Sekunden), alles andere läuft echt.
    jest.useFakeTimers({ now: Date.now() + 2_000, doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance'] });
    try {
      const second = await restores.start(instance.id, body, ACTOR, SOURCE);
      expect(second.newSubdomain).not.toBe(first.newSubdomain);
      jest.useRealTimers();
      // Der Hintergrundlauf der zweiten Wiederherstellung muss fertig sein, bevor der Test endet (sonst läuft er in spätere Tests hinein).
      await waitUntil(
        async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: second.id } })).status === 'ready',
        'zweite Wiederherstellung bereit',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('meldet „keine Sicherung", wenn es ohne Angabe nichts Wiederherstellbares gibt', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    await prisma.backup.update({ where: { id: backup.id }, data: { sha256: null } });
    await expect(
      restores.start(instance.id, { ageIdentity: AGE_IDENTITY, confirmName: instance.subdomain } as RestoreStartDto, ACTOR, SOURCE),
    ).rejects.toMatchObject({ errorCode: 'backup_not_found' });
    expect(mock.calls.filter((c) => c === 'createApplication')).toHaveLength(0);
  });

  it('eine Sicherung ohne gemeldete Prüfsumme lässt sich nicht wiederherstellen — nichts wird angelegt', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    await prisma.backup.update({ where: { id: backup.id }, data: { sha256: null } });
    await expect(restores.start(instance.id, dto(backup.id, instance.subdomain), ACTOR, SOURCE)).rejects.toBeInstanceOf(
      BackupNotRestorableError,
    );
    expect(await prisma.instanceRestore.count({ where: { instanceId: instance.id } })).toBe(0);
    expect(mock.calls.filter((c) => c === 'createApplication')).toHaveLength(0);
  });

  it('verlangt den eingetippten Instanznamen — sonst passiert NICHTS', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    await expect(restores.start(instance.id, dto(backup.id, 'falscher-name'), ACTOR, SOURCE)).rejects.toBeInstanceOf(
      RestoreConfirmationError,
    );
    expect(await prisma.instanceRestore.count({ where: { instanceId: instance.id } })).toBe(0);
    expect(mock.calls.filter((c) => c === 'createApplication')).toHaveLength(0);
  });

  it('lehnt eine vergebene oder ungültige neue Subdomain ab', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    await expect(
      restores.start(instance.id, dto(backup.id, instance.subdomain, { newSubdomain: instance.subdomain }), ACTOR, SOURCE),
    ).rejects.toBeInstanceOf(SubdomainTakenError);
    await expect(
      restores.start(instance.id, dto(backup.id, instance.subdomain, { newSubdomain: 'www' }), ACTOR, SOURCE),
    ).rejects.toMatchObject({ errorCode: 'subdomain_invalid' });
    expect(await prisma.instanceRestore.count({ where: { instanceId: instance.id } })).toBe(0);
  });

  it('lässt keine zweite Wiederherstellung zugleich zu', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    agent.runningPolls = 1_000_000;
    try {
      await restores.start(instance.id, dto(backup.id, instance.subdomain), ACTOR, SOURCE);
      await expect(
        restores.start(instance.id, dto(backup.id, instance.subdomain), ACTOR, SOURCE),
      ).rejects.toBeInstanceOf(RestoreInProgressError);
    } finally {
      agent.runningPolls = 1;
    }
  });

  it('meldet einen Fehlschlag des Agents sichtbar als „failed", ohne Schlüssel und ohne etwas zu löschen', async () => {
    const { mock, restores } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    agent.finalStatus = 'failed';
    agent.finalMessage = `pg_restore: Fehler beim Entschlüsseln mit ${AGE_IDENTITY}`;
    let started!: RestoreView;
    try {
      started = await restores.start(instance.id, dto(backup.id, instance.subdomain), ACTOR, SOURCE);
      await waitUntil(
        async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'failed',
        'Wiederherstellung gescheitert',
      );
    } finally {
      agent.finalStatus = 'succeeded';
      agent.finalMessage = undefined;
    }
    const row = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } });
    expect(row.message).toContain('Fehlgeschlagen');
    expect(row.message).toContain('Es wurde nichts gelöscht');
    expect(JSON.stringify(row)).not.toContain(AGE_IDENTITY);
    const errors = await prisma.auditLog.findMany({ where: { objectId: started.id } });
    expect(JSON.stringify(errors)).not.toContain(AGE_IDENTITY);
    // Eine gescheiterte Wiederherstellung ist nicht übernehmbar.
    await expect(restores.adopt(instance.id, started.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(
      RestoreNotAdoptableError,
    );
  });

  it('endet bei nicht erreichbarem Agent auf „failed" mit klarem Text (kein stilles Scheitern)', async () => {
    const { mock } = build();
    const { instance, backup } = await withInstanceAndBackup(mock);
    const deadClient = new BackupAgentClient(
      new ConfigService({ BACKUP_AGENT_URL: 'http://127.0.0.1:9', BACKUP_AGENT_SECRET: AGENT_SECRET }),
    );
    const provisioner = registryOf(mockProvisioner(mock));
    const noWait = async () => undefined;
    const provisioning = new InstanceProvisioningService(prisma, audit, instanceContract, provisioner, noWait, async () => true, crypto);
    const instances = new InstanceService(prisma, audit, crypto, instanceContract, provisioning, provisioner, undefined, unreachableReleases as never);
    const restores = new InstanceRestoreService(
      prisma, audit, instanceContract, provisioner, noWait, async () => true, crypto, instances, deadClient, manifest,
    );
    const started = await restores.start(instance.id, dto(backup.id, instance.subdomain), ACTOR, SOURCE);
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'failed',
      'Wiederherstellung gescheitert (Agent fehlt)',
    );
    const row = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } });
    expect(row.message).toContain('nicht erreichbar');
  });
});

describe('Übernahme', () => {
  async function readyRestore() {
    const ctx = build();
    const base = await withInstanceAndBackup(ctx.mock);
    const started = await ctx.restores.start(base.instance.id, dto(base.backup.id, base.instance.subdomain), ACTOR, SOURCE);
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'ready',
      'Wiederherstellung bereit',
    );
    const restore = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } });
    return { ...ctx, ...base, restore };
  }

  it('stoppt die alte Instanz, hängt die Adresse um, stellt die Anwendungs-ID atomar um und löscht NICHTS', async () => {
    const { mock, restores, instance, old, restore, company } = await readyRestore();
    const instancesBefore = await prisma.instance.count();
    const backupsBefore = await prisma.backup.count({ where: { instanceId: instance.id } });
    const oldEnvironment = (await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).environmentEncrypted;
    const newEnvironment = restore.environmentEncrypted;

    const adopted = await restores.adopt(instance.id, restore.id, ACTOR, SOURCE);
    expect(adopted.status).toBe('adopted');
    expect(adopted.adoptedAt).not.toBeNull();

    // Alte Instanz GESTOPPT (nicht gelöscht) und unter neuer Domain:
    expect(mock.stopped).toEqual([old.uuid]);
    expect(mock.deleted).toEqual([]);
    const renamed = mock.applicationsList.find((a) => a.uuid === old.uuid)?.domains[0];
    expect(renamed).toMatch(new RegExp(`^${instance.subdomain}-alt-\\d{14}\\.example\\.com$`));
    // Die wiederhergestellte Anwendung trägt die Original-Adresse und wurde neu ausgerollt:
    expect(mock.applicationsList.find((a) => a.uuid === restore.providerRef)?.domains).toEqual([`${instance.subdomain}.example.com`]);
    expect(mock.versionsSet.map((v) => v.uuid)).toEqual([restore.providerRef]);
    // Zeile umgestellt — die Subdomain BLEIBT:
    const row = await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } });
    expect(row).toMatchObject({
      subdomain: instance.subdomain,
      providerRef: restore.providerRef,
      status: 'active',
    });
    // Die Umgebung der neuen Anwendung ist mit übergegangen (verschlüsselt, nicht leer).
    expect(row.environmentEncrypted).not.toBeNull();
    expect(row.environmentEncrypted).toBe(newEnvironment);
    // Tauschen statt löschen: die alte Umgebung liegt jetzt an der Wiederherstellung (bis zur Löschung).
    const swapped = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: restore.id } });
    expect(swapped.environmentEncrypted).toBe(oldEnvironment);
    // Nichts verschwunden:
    expect(await prisma.instance.count()).toBe(instancesBefore);
    expect(await prisma.backup.count({ where: { instanceId: instance.id } })).toBe(backupsBefore);
    expect(await prisma.company.count({ where: { id: company.id } })).toBe(1);
    // Audit mit ALTEN Werten, Verlauf der Organisation:
    const trail = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'instance.restore_adopted', objectId: instance.id },
    });
    expect(trail.beforeValue).toMatchObject({ subdomain: instance.subdomain, providerRef: old.uuid });
    expect(trail.afterValue).toMatchObject({
      subdomain: instance.subdomain,
      providerRef: restore.providerRef,
      oldDomain: renamed,
      interimSubdomain: restore.newSubdomain,
    });
    const notes = await prisma.note.findMany({ where: { companyId: company.id, bySystem: true } });
    expect(notes.some((n) => n.text.includes('gestoppt, ihre Domain in') && n.text.includes('NICHT gelöscht'))).toBe(true);
  });

  it('Instanz-Vertrag 2: die neue Umgebung trägt dieselben ORGANISATION_*-Werte, der Abgleichsstand wird verworfen und die Verwaltung gewinnt', async () => {
    const ctx = build();
    const base = await withInstanceAndBackup(ctx.mock);
    const organisation = {
      ORGANISATION_TOKEN: 'a'.repeat(64),
      ORGANISATION_SIGNING_KEY: 'b'.repeat(64),
      ORGANISATION_NOTIFY_URL: `https://verwaltung.example.com/api/organisation/notice/${base.instance.id}`,
    };
    await prisma.instance.update({ where: { id: base.instance.id }, data: { environmentEncrypted: crypto.encrypt(JSON.stringify(organisation)) } });
    await prisma.organisationSync.create({ data: { instanceId: base.instance.id, lastSent: { 'organisation.name': 'Alt' }, lastSyncedAt: new Date(), pullPending: true } });
    const started = await ctx.restores.start(base.instance.id, dto(base.backup.id, base.instance.subdomain), ACTOR, SOURCE);
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'ready',
      'Wiederherstellung bereit',
    );
    const restore = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } });
    expect(JSON.parse(crypto.decrypt(restore.environmentEncrypted as string))).toMatchObject(organisation);

    await ctx.restores.adopt(base.instance.id, restore.id, ACTOR, SOURCE);
    expect(JSON.parse(crypto.decrypt((await prisma.instance.findUniqueOrThrow({ where: { id: base.instance.id } })).environmentEncrypted as string))).toMatchObject(organisation);
    const sync = await prisma.organisationSync.findUniqueOrThrow({ where: { instanceId: base.instance.id } });
    expect(sync).toMatchObject({ lastSent: null, pushPending: true, pullPending: false });
    expect((await prisma.company.findUniqueOrThrow({ where: { id: base.company.id } })).organisationChangedAt).not.toBeNull();
  });

  it('stellt die alte Instanz unter ihre Adresse zurück und startet sie, wenn das Umhängen scheitert', async () => {
    const { mock, restores, instance, old, restore } = await readyRestore();
    // Das Ausrollen der neuen Anwendung schlägt fehl — NACH dem Umbenennen der alten Domain.
    mock.failsAt = 'setVersion';

    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(AdoptSwapFailedError);
    mock.failsAt = null;

    expect(mock.started).toEqual([old.uuid]);
    expect(mock.stopped).toEqual([old.uuid, restore.providerRef]);
    expect(mock.deleted).toEqual([]);
    expect(mock.applicationsList.find((a) => a.uuid === old.uuid)?.domains).toEqual([`${instance.subdomain}.example.com`]);
    expect(mock.applicationsList.find((a) => a.uuid === restore.providerRef)?.domains).toEqual([`${restore.newSubdomain}.example.com`]);
    // Die Zeile ist unberührt, die Wiederherstellung bleibt übernehmbar.
    const row = await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } });
    expect(row).toMatchObject({ subdomain: instance.subdomain, providerRef: old.uuid });
    expect((await prisma.instanceRestore.findUniqueOrThrow({ where: { id: restore.id } })).status).toBe('ready');
  });

  it('stellt die alte Instanz zurück, wenn die Datenbank NACH dem Umhängen scheitert', async () => {
    const { mock, restores, instance, old, restore } = await readyRestore();
    const spy = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('Datenbank weg'));

    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toThrow('Datenbank weg');
    spy.mockRestore();

    expect(mock.started).toEqual([old.uuid]);
    expect(mock.deleted).toEqual([]);
    expect(mock.applicationsList.find((a) => a.uuid === old.uuid)?.domains).toEqual([`${instance.subdomain}.example.com`]);
    expect(mock.applicationsList.find((a) => a.uuid === restore.providerRef)?.domains).toEqual([`${restore.newSubdomain}.example.com`]);
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).providerRef).toBe(old.uuid);
    expect((await prisma.instanceRestore.findUniqueOrThrow({ where: { id: restore.id } })).status).toBe('ready');
  });

  it('kürzt den Stamm, damit Zwischenadresse und umbenannte Domain höchstens 63 Zeichen haben', () => {
    const long = `${'a'.repeat(61)}-b`;
    expect(withSuffix(long, '-r20261206')).toHaveLength(63);
    expect(withSuffix(long, '-alt-20261206').length).toBeLessThanOrEqual(63);
    expect(withSuffix(`${'a'.repeat(49)}-b`, '-alt-20261206')).toBe(`${'a'.repeat(49)}-alt-20261206`);
    expect(withSuffix('kurz', '-r20261206')).toBe('kurz-r20261206');
  });

  it('behält bei einem Sicherungsplan nach {subdomain} den bisherigen Weg: Übernahme unter der Zwischenadresse', async () => {
    const legacy = {
      provisioning: { backup: { ...provisioning.backup, composeProjectPattern: '{subdomain}' } },
    };
    const ctx = build({ provisioning: legacy.provisioning, app: () => legacy } as unknown as ManifestService);
    const base = await withInstanceAndBackup(ctx.mock);
    const started = await ctx.restores.start(base.instance.id, dto(base.backup.id, base.instance.subdomain), ACTOR, SOURCE);
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'ready',
      'Wiederherstellung bereit (alter Weg)',
    );
    const restore = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } });
    const setDomainBefore = ctx.mock.calls.filter((c) => c === 'setDomain').length;

    await ctx.restores.adopt(base.instance.id, restore.id, ACTOR, SOURCE);

    expect(ctx.mock.calls.filter((c) => c === 'setDomain').length).toBe(setDomainBefore);
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: base.instance.id } })).subdomain).toBe(restore.newSubdomain);
  });

  it('startet ohne Adress-Erhalt die gestoppte alte Instanz wieder, wenn die Transaktion scheitert', async () => {
    const legacy = { provisioning: { backup: { ...provisioning.backup, composeProjectPattern: '{subdomain}' } } };
    const ctx = build({ provisioning: legacy.provisioning, app: () => legacy } as unknown as ManifestService);
    const base = await withInstanceAndBackup(ctx.mock);
    const started = await ctx.restores.start(base.instance.id, dto(base.backup.id, base.instance.subdomain), ACTOR, SOURCE);
    await waitUntil(
      async () => (await prisma.instanceRestore.findUniqueOrThrow({ where: { id: started.id } })).status === 'ready',
      'Wiederherstellung bereit (alter Weg, Fehlerfall)',
    );
    const spy = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('Datenbank weg'));
    await expect(ctx.restores.adopt(base.instance.id, started.id, ACTOR, SOURCE)).rejects.toThrow('Datenbank weg');
    spy.mockRestore();
    expect(ctx.mock.stopped).toEqual([base.old.uuid]);
    expect(ctx.mock.started).toEqual([base.old.uuid]);
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: base.instance.id } })).adoptingSince).toBeNull();
  });

  it('übernimmt bei zwei GLEICHZEITIGEN Aufrufen genau einmal', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    const results = await Promise.allSettled([
      restores.adopt(instance.id, restore.id, ACTOR, SOURCE),
      restores.adopt(instance.id, restore.id, ACTOR, SOURCE),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(RestoreNotAdoptableError);
    const audits = await prisma.auditLog.count({ where: { action: 'instance.restore_adopted', objectId: instance.id } });
    expect(audits).toBe(1);
    // Der Verlierer hat den Anbieter nie angefasst: die alte Anwendung wurde genau einmal gestoppt.
    expect(mock.stopped).toHaveLength(1);
  });

  it('lässt den Verlierer den Anbieter nie anfassen, solange eine Übernahme der Instanz läuft', async () => {
    const { mock, restores, instance, old, restore } = await readyRestore();
    await prisma.instance.update({ where: { id: instance.id }, data: { adoptingSince: new Date() } });
    const callsBefore = [...mock.calls];

    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(RestoreNotAdoptableError);

    expect(mock.calls).toEqual(callsBefore);
    expect(mock.stopped).toEqual([]);
    expect(mock.applicationsList.find((a) => a.uuid === old.uuid)?.domains).toEqual([`${instance.subdomain}.example.com`]);
  });

  it('übernimmt nicht, wenn die Wiederherstellung schon die Anwendung der Instanz ist, und gibt die Sperre frei', async () => {
    const { mock, restores, instance, old, restore } = await readyRestore();
    await prisma.instanceRestore.update({ where: { id: restore.id }, data: { providerRef: old.uuid } });
    const callsBefore = [...mock.calls];
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(RestoreNotAdoptableError);
    expect(mock.calls).toEqual(callsBefore);
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).adoptingSince).toBeNull();
  });

  it('übernimmt eine verwaiste Übernahme-Sperre nach einer Stunde', async () => {
    const { restores, instance, restore } = await readyRestore();
    await prisma.instance.update({ where: { id: instance.id }, data: { adoptingSince: new Date(Date.now() - 61 * 60 * 1000) } });
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).resolves.toMatchObject({ status: 'adopted' });
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).adoptingSince).toBeNull();
  });

  it('lässt zwei verschiedene Wiederherstellungen derselben Instanz nicht parallel übernehmen', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    const second = await prisma.instanceRestore.create({
      data: {
        instanceId: instance.id,
        backupId: restore.backupId,
        newSubdomain: `${restore.newSubdomain}-2`,
        providerRef: restore.providerRef,
        environmentEncrypted: restore.environmentEncrypted,
        status: 'ready',
      },
    });
    const results = await Promise.allSettled([
      restores.adopt(instance.id, restore.id, ACTOR, SOURCE),
      restores.adopt(instance.id, second.id, ACTOR, SOURCE),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(mock.stopped).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { action: 'instance.restore_adopted', objectId: instance.id } })).toBe(1);
  });

  it('übernimmt nicht, solange ein Update der Instanz läuft', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    await prisma.instance.update({ where: { id: instance.id }, data: { updateState: 'running', updateStartedAt: new Date() } });
    const callsBefore = [...mock.calls];
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(RestoreNotAdoptableError);
    expect(mock.calls).toEqual(callsBefore);
  });

  it('meldet einen gescheiterten Rückweg nach einem Datenbankfehler und gibt die Sperre nicht frei', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async () => {
      mock.failsAt = 'stopApplication';
      throw new Error('Datenbank weg');
    }) as never);
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(AdoptUndoFailedError);
    spy.mockRestore();
    mock.failsAt = null;
    expect(await prisma.auditLog.count({ where: { action: 'instance.restore_unclear', objectId: instance.id } })).toBe(1);
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).adoptingSince).not.toBeNull();
  });

  it('versucht beim Rückweg jeden Schritt einzeln und meldet „Rückweg gescheitert“, wenn das Umhängen UND der Domain-Tausch scheitern', async () => {
    const { mock, restores, instance, old, restore } = await readyRestore();
    mock.failsAt = 'setDomain';
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(AdoptUndoFailedError);
    mock.failsAt = null;
    // Trotz des Fehlers im Domain-Tausch wurde die alte Anwendung wieder gestartet.
    expect(mock.started).toEqual([old.uuid]);
    expect(await prisma.auditLog.count({ where: { action: 'instance.restore_unclear', objectId: instance.id } })).toBe(1);
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).adoptingSince).not.toBeNull();
  });

  it('gibt nur die EIGENE Übernahme-Sperre frei', async () => {
    const { restores, instance, restore } = await readyRestore();
    const foreign = new Date(Date.now() + 5_000);
    const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async () => {
      await prisma.instance.update({ where: { id: instance.id }, data: { adoptingSince: foreign } });
      throw new Error('Datenbank weg');
    }) as never);
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toThrow('Datenbank weg');
    spy.mockRestore();
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).adoptingSince?.getTime()).toBe(foreign.getTime());
  });

  it('lässt bei unlesbarem Stand nach der Transaktion alles stehen und meldet „Zustand unklar“', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    const tx = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('Verbindung weg'));
    // Das erste Lesen (erneute Prüfung nach dem Anspruch) geht durch, erst das Nachlesen nach dem Fehler scheitert.
    const realFind = prisma.instanceRestore.findUnique.bind(prisma.instanceRestore) as (a: unknown) => Promise<unknown>;
    const read = jest
      .spyOn(prisma.instanceRestore, 'findUnique')
      .mockImplementationOnce(realFind as never)
      .mockRejectedValueOnce(new Error('Verbindung weg'));
    const startedBefore = [...mock.started];

    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(AdoptStateUnclearError);
    tx.mockRestore();
    read.mockRestore();

    expect(mock.started).toEqual(startedBefore);
    expect(await prisma.auditLog.count({ where: { action: 'instance.restore_unclear', objectId: instance.id } })).toBe(1);
    // Die Sperre bleibt, bis sie abläuft.
    expect((await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } })).adoptingSince).not.toBeNull();
  });

  it('gibt den Anspruch frei, wenn das Umhängen scheitert, und zählt nach unklarem COMMIT den Stand der Datenbank', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    mock.failsAt = 'setVersion';
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(AdoptSwapFailedError);
    mock.failsAt = null;
    expect((await prisma.instanceRestore.findUniqueOrThrow({ where: { id: restore.id } })).status).toBe('ready');

    // COMMIT ging durch, der Aufrufer sieht trotzdem einen Fehler: nichts wird zurückgestellt.
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
      await real(...a);
      throw new Error('Zeitüberschreitung nach COMMIT');
    }) as never);
    const startedBefore = [...mock.started];
    const view = await restores.adopt(instance.id, restore.id, ACTOR, SOURCE);
    spy.mockRestore();
    expect(view.status).toBe('adopted');
    expect(mock.started).toEqual(startedBefore);
  });

  it('stellt NICHTS um, wenn die alte Instanz sich nicht stoppen lässt', async () => {
    const { mock, restores, instance, restore } = await readyRestore();
    mock.failsAt = 'stopApplication';
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(AdoptStopFailedError);
    mock.failsAt = null;
    const row = await prisma.instance.findUniqueOrThrow({ where: { id: instance.id } });
    expect(row.subdomain).toBe(instance.subdomain);
    const still = await prisma.instanceRestore.findUniqueOrThrow({ where: { id: restore.id } });
    expect(still.status).toBe('ready');
  });

  it('übernimmt keine fremde oder nicht bereite Wiederherstellung', async () => {
    const { restores, instance, restore } = await readyRestore();
    await prisma.instanceRestore.update({ where: { id: restore.id }, data: { status: 'restoring' } });
    await expect(restores.adopt(instance.id, restore.id, ACTOR, SOURCE)).rejects.toBeInstanceOf(RestoreNotAdoptableError);
    await expect(restores.adopt(randomUUID(), restore.id, ACTOR, SOURCE)).rejects.toMatchObject({
      errorCode: 'restore_not_found',
    });
  });
});
