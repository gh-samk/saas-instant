import { randomUUID } from 'crypto';
import { datePlusDays, today, toDate } from '@saas-instant/shared';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../audit/audit.service';
import { InstanceContractService } from './instance-contract.service';
import { CryptoService } from '../crypto/crypto.service';
import {
  createCompany,
  newPrefix,
  prisma,
  cleanUp,
  disconnect,
} from '../test-support/company-provisioning';
import { InstanceProvisioningService } from './instance-provisioning.service';
import { InstanceService } from './instance.service';
import { ProviderMock, mockProvisioner, registryOf, unreachableReleases } from '../test-support/provider-mock';

/**
 * Die Übersicht „Instanzen" (gewünscht am 12.09.2026).
 *
 * Eigene Datei, nicht in `instance.integration.spec.ts`: Die Liste liest nur,
 * sie braucht keinen Aufbau und keine Coolify-Attrappe mit Verhalten.
 */
jest.setTimeout(60_000);

const PREFIX = newPrefix('instanz-liste');

function build(): InstanceService {
  const audit = new AuditService(prisma);
  const crypto = new CryptoService({
    get: () => 'test-schluessel-mindestens-32-zeichen-lang-x',
  } as never);
  const instanceContract = new InstanceContractService(
    new ConfigService({
      CONTROL_INSTANCE_BASE_DOMAIN: 'example.com',
    }),
  );
  const mock = new ProviderMock();
  const provisioning = new InstanceProvisioningService(
    prisma,
    audit,
    instanceContract,
    registryOf(mockProvisioner(mock)),
    async () => undefined,
    async () => true,
    crypto,
  );
  return new InstanceService(prisma, audit, crypto, instanceContract, provisioning, registryOf(mockProvisioner(mock)), undefined, unreachableReleases as never);
}

afterAll(async () => {
  await cleanUp(PREFIX);
  await disconnect();
});

describe('Die Übersicht aller Instanzen', () => {
  it('liefert Subdomain, Adresse, Status und Organisation — sortiert nach Subdomain', async () => {
    const identifier = randomUUID().slice(0, 6);
    const a = await createCompany(PREFIX);
    const b = await createCompany(PREFIX);
    await prisma.instance.create({
      data: { subscriptionId: a.subscriptionId, subdomain: `zz-liste-${identifier}`, status: 'active' },
    });
    await prisma.instance.create({
      data: { subscriptionId: b.subscriptionId, subdomain: `aa-liste-${identifier}`, status: 'provisioning' },
    });

    const own = (await build().all()).filter((e) => e.subdomain.endsWith(identifier));

    expect(own.map((e) => e.subdomain)).toEqual([
      `aa-liste-${identifier}`,
      `zz-liste-${identifier}`,
    ]);
    expect(own[0]).toMatchObject({
      status: 'provisioning',
      url: `https://aa-liste-${identifier}.example.com`,
      company: { id: b.id, name: b.name },
    });
    expect(own[1]!.company.id).toBe(a.id);
  });

  it('blendet gelöschte Instanzen standardmäßig aus und zeigt sie auf Wunsch, auch je Organisation', async () => {
    const identifier = randomUUID().slice(0, 6);
    const a = await createCompany(PREFIX);
    const b = await createCompany(PREFIX);
    await prisma.instance.create({ data: { subscriptionId: a.subscriptionId, subdomain: `lebt-${identifier}`, status: 'active' } });
    await prisma.instance.create({
      data: { subscriptionId: b.subscriptionId, subdomain: `weg-${identifier}`, status: 'archived', deletedAt: new Date() },
    });
    const names = async (filter: Parameters<ReturnType<typeof build>['all']>[0]) =>
      (await build().all(filter)).filter((e) => e.subdomain.endsWith(identifier)).map((e) => e.subdomain);

    expect(await names(undefined)).toEqual([`lebt-${identifier}`]);
    expect(await names({ deleted: 'include' })).toEqual([`lebt-${identifier}`, `weg-${identifier}`]);
    expect(await names({ deleted: 'only' })).toEqual([`weg-${identifier}`]);
    expect(await names({ deleted: 'include', companyId: b.id })).toEqual([`weg-${identifier}`]);
    expect((await build().all({ deleted: 'only' })).find((e) => e.subdomain === `weg-${identifier}`)?.deletedAt).not.toBeNull();
  });

  it('gibt keine Geheimnisse heraus', async () => {
    const identifier = randomUUID().slice(0, 6);
    const org = await createCompany(PREFIX);
    await prisma.instance.create({
      data: {
        subscriptionId: org.subscriptionId,
        subdomain: `geheim-liste-${identifier}`,
        status: 'active',
        metricsTokenEncrypted: 'verschluesselt-kennzahlen',
        setupTokenEncrypted: 'verschluesselt-setup',
      },
    });
    const entry = (await build().all()).find((e) => e.subdomain.endsWith(identifier));
    // Erlaubnisliste statt Verbotsliste: genau diese Felder, keins mehr.
    expect(Object.keys(entry!).sort()).toEqual(
      [
        'activePersons',
        'appSlug',
        'appVersion',
        'archivedAt',
        'backupMissing',
        'company',
        'createdAt',
        'deletedAt',
        'deployedVersion',
        'id',
        'lastBackupAt',
        'latestVersion',
        'status',
        'subdomain',
        'updateAvailable',
        'url',
      ].sort(),
    );
  });

  it('liefert Version, aktive Personen und Sicherungslage — mit der Frist der Aufgabe', async () => {
    const identifier = randomUUID().slice(0, 6);
    const fresh = await createCompany(PREFIX);
    const overdue = await createCompany(PREFIX);
    const never = await createCompany(PREFIX);
    const stopped = await createCompany(PREFIX);
    const mk = (subscriptionId: string, name: string, status: 'active' | 'stopped') =>
      prisma.instance.create({
        data: { subscriptionId, subdomain: `${name}-${identifier}`, status, appVersion: '1.4.2' },
      });
    const a = await mk(fresh.subscriptionId, 'frisch', 'active');
    const b = await mk(overdue.subscriptionId, 'alt', 'active');
    await mk(never.subscriptionId, 'nie', 'active');
    const d = await mk(stopped.subscriptionId, 'aus', 'stopped');
    const day = (back: number) => toDate(datePlusDays(today(), -back));
    // Frist: BACKUP_MISSING_AFTER_DAYS (2) — gestern ist in Ordnung, vor drei Tagen nicht.
    await prisma.backup.create({ data: { instanceId: a.id, date: day(1), sizeBytes: 10n } });
    await prisma.backup.create({ data: { instanceId: b.id, date: day(3), sizeBytes: 10n } });
    await prisma.backup.create({ data: { instanceId: b.id, date: day(9), sizeBytes: 10n } });
    // Zwei Abfragen: die jüngere erfolgreiche zählt, die gescheiterte nicht.
    await prisma.metric.create({
      data: { instanceId: a.id, date: day(5), activePersons: 3, fetchSuccessful: true },
    });
    await prisma.metric.create({
      data: { instanceId: a.id, date: day(1), activePersons: 7, fetchSuccessful: true },
    });
    await prisma.metric.create({
      data: { instanceId: a.id, date: day(0), activePersons: null, fetchSuccessful: false },
    });
    await prisma.metric.create({
      data: { instanceId: d.id, date: day(1), activePersons: 5, fetchSuccessful: true },
    });

    const own = (await build().all()).filter((e) => e.subdomain.endsWith(identifier));
    const by = Object.fromEntries(own.map((e) => [e.subdomain.split('-')[0], e]));

    expect(by['frisch']).toMatchObject({
      appVersion: '1.4.2',
      activePersons: 7,
      lastBackupAt: datePlusDays(today(), -1),
      backupMissing: false,
    });
    expect(by['alt']).toMatchObject({
      activePersons: null,
      lastBackupAt: datePlusDays(today(), -3),
      backupMissing: true,
    });
    expect(by['nie']).toMatchObject({ lastBackupAt: null, backupMissing: true });
    // Nicht laufend: weder Personen noch Alarm.
    expect(by['aus']).toMatchObject({ activePersons: null, backupMissing: false });
  });
});
