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
  waitUntil,
} from '../test-support/company-provisioning';
import { InstanceProvisioningService } from './instance-provisioning.service';
import { InstanceService } from './instance.service';
import { MOCK_COMMIT, ProviderMock, mockProvisioner, registryOf, unreachableReleases } from '../test-support/provider-mock';

/**
 * Die Versionsangabe einer NEU ANGELEGTEN Instanz (12.09.2026).
 *
 * Vorher meldete jede neue Instanz unter `/api/version` „dev": Coolify legt
 * `SOURCE_COMMIT` beim Lesen der Compose-Datei leer an und trägt dann seinen
 * eigenen Wert nicht mehr ein. Der Aufbau setzt sie deshalb selbst — auf den
 * Commit, den das erste Ausrollen ausgecheckt hat, VOR dem zweiten.
 *
 * Eigene Datei, nicht in `instance.integration.spec.ts`.
 */
jest.setTimeout(60_000);

const PREFIX = newPrefix('instanz-quellstand');
const SOURCE = { ip: '203.0.113.9', userAgent: 'Jest-Integration' };
const ACTOR = { userId: null, name: 'sam' };

const audit = new AuditService(prisma);
const crypto = new CryptoService({
  get: () => 'test-schluessel-mindestens-32-zeichen-lang-x',
} as never);
const instanceContract = new InstanceContractService(
  new ConfigService({
    CONTROL_INSTANCE_BASE_DOMAIN: 'example.com',
    CONTROL_INSTANCE_SMTP_HOST: 'mail.example.com',
    CONTROL_INSTANCE_SMTP_USER: 'noreply@example.com',
    CONTROL_INSTANCE_SMTP_PASS: 'attrappe-passwort',
    CONTROL_INSTANCE_SMTP_FROM: 'Mein Produkt <noreply@example.com>',
  }),
);

async function createWith(subdomain: string, commit: string | null) {
  const mock = new ProviderMock();
  mock.commit = commit;
  const provisioning = new InstanceProvisioningService(
    prisma,
    audit,
    instanceContract,
    registryOf(mockProvisioner(mock)),
    async () => undefined,
    async () => true,
    crypto,
  );
  const service = new InstanceService(prisma, audit, crypto, instanceContract, provisioning, registryOf(mockProvisioner(mock)), undefined, unreachableReleases as never);
  const company = await createCompany(PREFIX);
  await service.createPreview(company.subscriptionId, subdomain, ACTOR, SOURCE);
  await service.create(company.subscriptionId, subdomain, ACTOR, SOURCE);

  const end = async () =>
    prisma.instance.findUniqueOrThrow({ where: { subscriptionId: company.subscriptionId } });
  await waitUntil(async () => {
    const i = await end();
    return i.status === 'active' || i.message?.startsWith('Fehlgeschlagen') === true;
  }, 'der Aufbau ist durch');
  const instance = await end();
  return { mock, instance, environment: mock.environment.get(instance.providerRef!) ?? {} };
}

beforeAll(async () => {
  await cleanUp('instanz-quellstand');
});

afterAll(async () => {
  await cleanUp(PREFIX);
  await disconnect();
});

describe('SOURCE_COMMIT einer neu angelegten Instanz', () => {
  it('ist der Commit des ersten Ausrollens — gesetzt VOR dem zweiten', async () => {
    const { mock, instance, environment } = await createWith('quellstand-mit', MOCK_COMMIT);

    expect(instance.status).toBe('active');
    expect(environment['SOURCE_COMMIT']).toBe(MOCK_COMMIT);

    // Erst ausrollen (Coolify klont und nennt den Commit), dann setzen, dann
    // das zweite Ausrollen — nur das startet die Container mit dem Wert.
    const first = mock.calls.indexOf('startDeploy');
    const set = mock.calls.lastIndexOf('setEnvironmentVariable');
    const second = mock.calls.lastIndexOf('startDeploy');
    expect(first).toBeLessThan(set);
    expect(set).toBeLessThan(second);
  });

  it('lässt den Aufbau heil, wenn Coolify keinen Commit nennt — nur die Anzeige fehlt', async () => {
    const { instance, environment } = await createWith('quellstand-ohne', null);

    expect(instance.status).toBe('active');
    expect(environment['SOURCE_COMMIT']).toBeUndefined();
  });
});
