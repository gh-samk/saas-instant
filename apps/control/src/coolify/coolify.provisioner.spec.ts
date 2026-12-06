import { ProvisioningFailedError } from '../provisioning/provisioner';
import { ProviderMock } from '../test-support/provider-mock';
import { CoolifyProvisioner, toProvisionStatus } from './coolify.provisioner';

const NO_WAIT = async () => undefined;
const REQUEST = {
  name: 'instance-muster',
  host: 'app-muster.example.com',
  source: { repository: 'git@example:repo.git', composePath: '/docker-compose.coolify.yml' },
  environment: { APP_URL: 'https://app-muster.example.com', SETUP_TOKEN: 'a', METRICS_TOKEN: 'b', EXTRA: 'c' },
};

describe('CoolifyProvisioner — create', () => {
  it('legt an, setzt JEDE Umgebungsvariable und die Domäne des Requests, rollt zweimal aus', async () => {
    const coolify = new ProviderMock();
    const provisioner = new CoolifyProvisioner(coolify, NO_WAIT);
    const created: string[] = [];
    const progress: string[] = [];

    const result = await provisioner.create(REQUEST, {
      onCreated: (ref) => void created.push(ref),
      onProgress: (text) => void progress.push(text),
    });

    expect(created).toEqual([result.ref]);
    expect(coolify.applicationsList[0]).toMatchObject({
      name: 'instance-muster',
      domains: ['app-muster.example.com'],
    });
    expect(coolify.environment.get(result.ref)).toMatchObject(REQUEST.environment);
    // Reihenfolge: anlegen, Umgebung, 1. Ausrollen, Domäne, 2. Ausrollen.
    const calls = coolify.calls.filter((c) => c !== 'getDeployment');
    expect(calls[0]).toBe('createApplication');
    expect(calls.slice(1, 5)).toEqual(Array(4).fill('setEnvironmentVariable'));
    expect(calls[5]).toBe('startDeploy');
    expect(calls.filter((c) => c === 'startDeploy')).toHaveLength(2);
    expect(calls.indexOf('setDomain')).toBeGreaterThan(calls.indexOf('startDeploy'));
    expect(progress.length).toBeGreaterThanOrEqual(4);
    expect(result.commit).not.toBeNull();
  });

  it('meldet ein gescheitertes Deployment als ProvisioningFailedError mit Klartext', async () => {
    const coolify = new ProviderMock();
    coolify.deployments.set('attrappe-deploy-attrappe-app-1', 'failed');
    const provisioner = new CoolifyProvisioner(coolify, NO_WAIT);

    const error = await provisioner.create(REQUEST).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProvisioningFailedError);
    expect((error as Error).message).toContain('Fehlgeschlagen: Das erste Deployment endete mit „failed"');
    expect((error as Error).message).toContain('instance-muster');
  });

  it('wirft einen fremden Fehler unverändert (kein Klartext vorgetäuscht)', async () => {
    const coolify = new ProviderMock();
    coolify.failsAt = 'createApplication';
    await expect(new CoolifyProvisioner(coolify, NO_WAIT).create(REQUEST)).rejects.not.toBeInstanceOf(
      ProvisioningFailedError,
    );
  });
});

describe('CoolifyProvisioner — status und stop', () => {
  it('listet, liest eine einzelne und kennt Unbekanntes als null', async () => {
    const coolify = new ProviderMock();
    const app = coolify.setUp('instance-a', 'a.example.com', 'running');
    const provisioner = new CoolifyProvisioner(coolify, NO_WAIT);

    expect(await provisioner.status()).toEqual([
      { ref: app.uuid, name: 'instance-a', domains: ['a.example.com'], status: 'running' },
    ]);
    expect(await provisioner.status(app.uuid)).toMatchObject({ ref: app.uuid });
    expect(await provisioner.status('weg')).toBeNull();
  });

  it('stoppt — und mehr gibt es nicht', async () => {
    const coolify = new ProviderMock();
    const app = coolify.setUp('instance-a', 'a.example.com', 'running');
    await new CoolifyProvisioner(coolify, NO_WAIT).stop(app.uuid);
    expect(coolify.stopped).toEqual([app.uuid]);
  });
});

describe('CoolifyProvisioner — neutraler Status', () => {
  it('übersetzt die Zustände von Coolify in running | stopped | failed | unknown', () => {
    expect(['running', 'running:healthy', 'degraded:unhealthy'].map(toProvisionStatus)).toEqual([
      'running',
      'running',
      'running',
    ]);
    expect(['exited', 'exited:unhealthy', 'stopped'].map(toProvisionStatus)).toEqual([
      'stopped',
      'stopped',
      'stopped',
    ]);
    expect(['error', 'failed'].map(toProvisionStatus)).toEqual(['failed', 'failed']);
    expect(['', 'restarting', 'unknown', 'etwas-neues'].map(toProvisionStatus)).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
  });

  it('liefert status() nur mit neutralen Werten — einzeln und als Liste', async () => {
    const mock = new ProviderMock();
    const provisioner = new CoolifyProvisioner(mock, NO_WAIT);
    const app = mock.setUp('instance-a', 'a.example.com', 'running:healthy');
    mock.setUp('instance-b', 'b.example.com', 'exited');

    expect((await provisioner.status(app.uuid))?.status).toBe('running');
    expect((await provisioner.status()).map((a) => a.status)).toEqual(['running', 'stopped']);
    expect(await provisioner.status('gibt-es-nicht')).toBeNull();
  });
});
