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
/** Ergebnis der „Vertrag prüfen"-Probe der Test-App (`App.contractCheckPassed`). */
let contractCheckPassed: boolean | null = null;

function setup(provisioning: Record<string, unknown>, others: Record<string, Record<string, unknown>> = {}) {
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
    CONTROL_APP_URL: 'https://verwaltung.example.com',
  };
  const config = new InstanceContractService(
    { get: (n: string) => values[n] } as unknown as ConfigService,
    {
      provisioning: section,
      app: (slug: string) => {
        const raw = slug === 'app' ? provisioning : others[slug];
        if (raw === undefined) return undefined;
        const fehler: string[] = [];
        return { provisioning: checkProvisioning(raw, fehler) };
      },
    } as unknown as ManifestService,
  );
  const mock = new ProviderMock();
  const updates: unknown[] = [];
  const prisma = {
    instance: {
      update: jest.fn(async (a: unknown) => void updates.push(a)),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    app: { findUnique: jest.fn(async () => ({ contractCheckPassed })) },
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
    repository: 'git@git.example.com:a/compose.git',
    instanceEnv: { TENANT: '{subdomain}', OPEN: '{setupToken}', READ: '{metricsToken}', HOST: '{domain}' },
  };

  it('nimmt Hostmuster, Namenspräfix und Umgebungsvorlagen aus dem Manifest', async () => {
    const { service, mock, updates, provider } = setup(MANIFEST);

    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider, 'app');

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

  it('legt jede App aus IHRER Compose-Quelle an — zwei Apps, zwei Repositories', async () => {
    const other = { ...MANIFEST, repository: 'git@git.example.com:b/compose.git', composePath: '/b.yml' };
    const { service, mock, provider } = setup(MANIFEST, { buch: other });

    await service.executeFrom('i1', 'eins', { metricsToken: 'mt', setupToken: 'st' }, provider, 'app');
    await service.executeFrom('i2', 'zwei', { metricsToken: 'mt', setupToken: 'st' }, provider, 'buch');

    expect([...mock.sources.values()]).toEqual([
      { repository: 'git@git.example.com:a/compose.git', composePath: '/docker-compose.coolify.yml' },
      { repository: 'git@git.example.com:b/compose.git', composePath: '/b.yml' },
    ]);
  });

  it('legt ohne App oder mit unbekannter App nichts an — kein Rückfall auf die Standard-App', async () => {
    const { service, mock, provider } = setup(MANIFEST);
    await service.executeFrom('i1', 'x', { metricsToken: 'mt', setupToken: 'st' }, provider);
    await service.executeFrom('i2', 'y', { metricsToken: 'mt', setupToken: 'st' }, provider, 'gibtsnicht');
    expect(mock.calls).not.toContain('createApplication');
  });

  it('prüft die Gesundheit am deklarierten Pfad des richtigen Hosts', async () => {
    const { service, health, provider } = setup(MANIFEST);
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider, 'app');
    expect(health).toHaveBeenCalledWith('app-muster.kunden.example.com', '/gesund');
  });

  it('legt die Umgebung VERSCHLÜSSELT an der Instanz ab — lesbar nur mit dem Schlüssel', async () => {
    const { service, updates, crypto, provider } = setup(MANIFEST);
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider, 'app');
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
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, 'unbekannt', 'app');
    expect(mock.calls).not.toContain('createApplication');
    const last = updates[updates.length - 1] as { data: { message: string } };
    expect(last.data.message).toContain('Unbekannter Anbieter');
  });

  it('meldet das Scheitern des Anbieters im Klartext an die Karte', async () => {
    const { service, mock, updates, provider } = setup(MANIFEST);
    mock.deployments.set('attrappe-deploy-attrappe-app-1', 'failed');
    await service.executeFrom('i1', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider, 'app');
    const last = updates[updates.length - 1] as { data: { message: string } };
    expect(last.data.message).toContain('Fehlgeschlagen: Das erste Deployment endete mit „failed"');
  });

  it('gibt einer neuen Instanz die ORGANISATION_*-Variablen nur mit Vertrag 2 UND bestandener Prüfung mit', async () => {
    const env = async (contract: 1 | 2, passed: boolean | null) => {
      contractCheckPassed = passed;
      const { service, mock, provider, updates } = setup({ ...MANIFEST, contract });
      await service.executeFrom('i2', 'muster', { metricsToken: 'mt', setupToken: 'st' }, provider, 'app');
      if (mock.applicationsList[0] === undefined) throw new Error(`Aufbau scheiterte: ${JSON.stringify(updates)}`);
      return mock.environment.get(mock.applicationsList[0].uuid) ?? {};
    };
    expect(await env(2, true)).toMatchObject({ ORGANISATION_NOTIFY_URL: expect.stringContaining('/api/organisation/notice/i2') });
    for (const [contract, passed] of [[2, null], [2, false], [1, true]] as const) {
      expect(Object.keys(await env(contract, passed)).filter((k) => k.startsWith('ORGANISATION_'))).toEqual([]);
    }
    contractCheckPassed = null;
  });
});
