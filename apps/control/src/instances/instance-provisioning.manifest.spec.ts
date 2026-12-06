import type { ConfigService } from '@nestjs/config';
import { InstanceContractService } from './instance-contract.service';
import { checkProvisioning } from '../manifest/sections/provisioning';
import type { ManifestService } from '../manifest/manifest.service';
import { InstanceProvisioningService } from './instance-provisioning.service';
import { CryptoService } from '../crypto/crypto.service';
import { ProviderMock, mockProvisioner, registryOf } from '../test-support/provider-mock';

/**
 * Das Manifest STEUERT die Anlage: Hostmuster, Umgebungsvorlagen, Compose-Quelle
 * und Health-Pfad kommen bei Coolify und beim Health-Check tatsächlich an.
 */
function setup(provisioning: Record<string, unknown>) {
  const errors: string[] = [];
  const section = checkProvisioning(provisioning, errors);
  expect(errors).toEqual([]);
  const values: Record<string, string> = {
    CONTROL_COOLIFY_TOKEN: 't',
    CONTROL_COOLIFY_PROJECT_UUID: 'p',
    CONTROL_COOLIFY_SERVER_UUID: 's',
    CONTROL_COOLIFY_DEPLOY_KEY_UUID: 'k',
    CONTROL_INSTANCE_SMTP_HOST: 'mail.example.com',
    CONTROL_INSTANCE_SMTP_FROM: 'a@example.com',
  };
  const config = new InstanceContractService(
    { get: (n: string) => values[n] } as unknown as ConfigService,
    { provisioning: section } as unknown as ManifestService,
  );
  const mock = new ProviderMock();
  const updates: unknown[] = [];
  const prisma = {
    instance: {
      update: jest.fn(async (a: unknown) => void updates.push(a)),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const health = jest.fn().mockResolvedValue(true);
  const crypto = new CryptoService({ get: () => 'test-schluessel-mindestens-32-zeichen-lang-x' } as never);
  const registry = registryOf(mockProvisioner(mock));
  const service = new InstanceProvisioningService(
    prisma as never,
    audit as never,
    config,
    registry,
    async () => undefined,
    health,
    crypto,
  );
  return { service, mock, health, config, updates, crypto, provider: registry.defaultName() };
}

describe('Manifest-gesteuerte Anlage einer Instanz', () => {
  const MANIFEST = {
    instanceDomainBase: 'kunden.example.com',
    subdomainPattern: 'app-{slug}.{base}',
    instancePrefix: 'crm',
    healthPath: '/gesund',
    instanceEnv: { TENANT: '{subdomain}', OPEN: '{setupToken}', READ: '{metricsToken}', HOST: '{domain}' },
  };

  it('nimmt Hostmuster, Namenspräfix und Umgebungsvorlagen aus dem Manifest', async () => {
    const { service, mock, updates, provider } = setup(MANIFEST);

    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider);

    const app = mock.applicationsList[0];
    expect(app.name).toBe('crm-muster');
    expect(app.domains).toEqual(['app-muster.kunden.example.com']);
    const env = mock.environment.get(app.uuid) ?? {};
    expect(env).toMatchObject({
      APP_URL: 'https://app-muster.kunden.example.com',
      TENANT: 'muster',
      OPEN: 'st',
      READ: 'mt',
      HOST: 'app-muster.kunden.example.com',
      SETUP_TOKEN: 'st',
      METRICS_TOKEN: 'mt',
    });
    expect(updates).toContainEqual({ where: { id: 'i1' }, data: { providerRef: app.uuid } });
  });

  it('prüft die Gesundheit am deklarierten Pfad des richtigen Hosts', async () => {
    const { service, health, provider } = setup(MANIFEST);
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider);
    expect(health).toHaveBeenCalledWith('app-muster.kunden.example.com', '/gesund');
  });

  it('legt die Umgebung VERSCHLÜSSELT an der Instanz ab — lesbar nur mit dem Schlüssel', async () => {
    const { service, updates, crypto, provider } = setup(MANIFEST);
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider);
    const stored = (
      updates as { where: { id: string }; data: { environmentEncrypted?: string } }[]
    ).find((u) => u.data.environmentEncrypted !== undefined);
    expect(stored?.where).toEqual({ id: 'i1' });
    const cipher = stored?.data.environmentEncrypted as string;
    // Weder die Geheimnisse noch die Schlüsselnamen stehen im Klartext da.
    expect(cipher).not.toContain('SETUP_TOKEN');
    const environment = JSON.parse(crypto.decrypt(cipher)) as Record<string, string>;
    expect(environment).toMatchObject({ SETUP_TOKEN: 'st', METRICS_TOKEN: 'mt' });
    expect(environment['JWT_SECRET']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lässt bei unbekanntem Anbieter nichts entstehen und meldet es der Karte', async () => {
    const { service, mock, updates } = setup(MANIFEST);
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, 'unbekannt');
    expect(mock.calls).not.toContain('createApplication');
    const last = updates[updates.length - 1] as { data: { message: string } };
    expect(last.data.message).toContain('Unbekannter Anbieter');
  });

  it('meldet das Scheitern des Anbieters im Klartext an die Karte', async () => {
    const { service, mock, updates, provider } = setup(MANIFEST);
    mock.deployments.set('attrappe-deploy-attrappe-app-1', 'failed');
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider);
    const last = updates[updates.length - 1] as { data: { message: string } };
    expect(last.data.message).toContain('Fehlgeschlagen: Das erste Deployment endete mit „failed"');
  });
});
