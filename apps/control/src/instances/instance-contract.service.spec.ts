import type { ConfigService } from '@nestjs/config';
import type { ManifestService } from '../manifest/manifest.service';
import {
  CONTRACT_PRESET,
  InstanceContractService,
  instanceHost,
  sanitize,
} from './instance-contract.service';

function contractWith(
  values: Record<string, string | undefined>,
  provisioning?: object,
  ownApplications: string[] = [],
) {
  const config = { get: (name: string) => values[name] } as unknown as ConfigService;
  const manifest =
    provisioning === undefined
      ? undefined
      : ({ provisioning, admin: { provisioning: { ownApplications } } } as unknown as ManifestService);
  return new InstanceContractService(config, manifest);
}

describe('Werte werden entwertet, bevor sie hinausgehen', () => {
  it('streift genau EIN Paar Anfuehrungszeichen ab', () => {
    expect(sanitize('"main"')).toBe('main');
    expect(sanitize("'main'")).toBe('main');
    expect(sanitize('  main  ')).toBe('main');
  });

  it('laesst einzelne Anfuehrungszeichen stehen', () => {
    expect(sanitize('"main')).toBe('"main');
  });

  it('macht aus leer `undefined`, damit die Vorgabe greift', () => {
    expect(sanitize('')).toBeUndefined();
    expect(sanitize('   ')).toBeUndefined();
    expect(sanitize('""')).toBeUndefined();
    expect(sanitize(undefined)).toBeUndefined();
  });
});

describe('Die Versanddaten für neue Instanzen', () => {
  const WITH = {
    CONTROL_INSTANCE_SMTP_HOST: 'mail.example.com',
    CONTROL_INSTANCE_SMTP_USER: 'noreply@example.com',
    CONTROL_INSTANCE_SMTP_PASS: 'geheim',
    CONTROL_INSTANCE_SMTP_FROM: 'Mein Produkt <noreply@example.com>',
  };

  it('liest sie aus dem eigenen Namensraum', () => {
    expect(contractWith(WITH).instanceSmtp()).toEqual({
      host: 'mail.example.com',
      port: '587',
      user: 'noreply@example.com',
      pass: 'geheim',
      from: 'Mein Produkt <noreply@example.com>',
    });
  });

  it('ist null ohne Host — dann wird keine Instanz angelegt', () => {
    const { CONTROL_INSTANCE_SMTP_HOST: _gone, ...without } = WITH;
    expect(contractWith(without).instanceSmtp()).toBeNull();
  });

  it('ist null ohne Absender — sonst griffe die Vorgabe noreply@example.com', () => {
    // Der Postausgang bindet den Absender an das Konto und wiese sie mit 553 ab.
    const { CONTROL_INSTANCE_SMTP_FROM: _gone, ...without } = WITH;
    expect(contractWith(without).instanceSmtp()).toBeNull();
  });

  it('nimmt NICHT die Versanddaten der Verwaltung selbst', () => {
    // Zwei Rollen: Wer den Postausgang der Verwaltung umstellt, soll nicht
    // nebenbei den aller Kunden umstellen.
    expect(contractWith({ SMTP_HOST: 'x', SMTP_FROM: 'y' }).instanceSmtp()).toBeNull();
  });
});

describe('Der Instanz-Vertrag', () => {
  it('ist ohne jede Einstellung neutral', () => {
    expect(contractWith({}).contract()).toEqual({
      baseDomain: 'example.com',
      subdomainPattern: '{slug}.{base}',
      healthPath: '/api/health',
      instancePrefix: 'instance',
      setupPath: '/api/setup/start',
      setupStatusPath: '/api/setup/status',
      metricsPath: '/api/intern/kennzahlen',
    });
  });

  it('liest das Manifest — ohne jeden Anbieter', () => {
    const k = contractWith(
      {},
      {
        instanceDomainBase: 'kunden.example.com',
        subdomainPattern: 'app-{slug}.{base}',
        healthPath: '/gesund',
        instancePrefix: 'crm',
        setupPath: '/einrichtung/start',
        setupStatusPath: '/einrichtung/status',
        metricsPath: '/intern/zahlen',
      },
    );
    expect(k.contract()).toEqual({
      baseDomain: 'kunden.example.com',
      subdomainPattern: 'app-{slug}.{base}',
      healthPath: '/gesund',
      instancePrefix: 'crm',
      setupPath: '/einrichtung/start',
      setupStatusPath: '/einrichtung/status',
      metricsPath: '/intern/zahlen',
    });
  });

  it('kennt bei einer Software ohne metrics-/setup-status-Pfad keinen (optional, null)', () => {
    const k = contractWith({}, { metricsPath: null, setupStatusPath: null });
    expect(k.contract().metricsPath).toBeNull();
    expect(k.contract().setupStatusPath).toBeNull();
  });

  it('baut den Hostnamen nach dem Muster des Manifests', () => {
    const k = contractWith({}, { instanceDomainBase: 'kunden.example.com', subdomainPattern: 'app-{slug}.{base}' });
    expect(instanceHost(k.contract(), 'muster')).toBe('app-muster.kunden.example.com');
    expect(instanceHost(CONTRACT_PRESET, 'muster')).toBe('muster.example.com');
  });

  it('reicht die Umgebungsvorlagen des Manifests weiter', () => {
    expect(contractWith({}, { instanceEnv: { A: '{subdomain}' } }).instanceEnvTemplates()).toEqual({ A: '{subdomain}' });
    expect(contractWith({}).instanceEnvTemplates()).toEqual({});
  });

  it('laesst die Umgebung das Manifest uebertrumpfen', () => {
    const k = contractWith(
      { CONTROL_INSTANCE_BASE_DOMAIN: 'env.example.com', CONTROL_INSTANCE_PREFIX: 'env' },
      { instanceDomainBase: 'manifest.example.com', instancePrefix: 'manifest' },
    );
    expect(k.contract().baseDomain).toBe('env.example.com');
    expect(k.contract().instancePrefix).toBe('env');
  });
});

/**
 * Die Ausschlussliste des Abgleichs: Welche Anwendungen NICHT als verwaist
 * gemeldet werden. Ein Filter, der zu weit greift, verdeckt genau den Befund,
 * für den es die Liste gibt.
 */
describe('Die eigenen Anwendungen des Betriebs', () => {
  it('sind ohne Einstellung leer: keine eigenen Deployments eines Betreibers', () => {
    expect(contractWith({}).ownApplications()).toEqual([]);
  });

  it('kommen aus dem Verwaltungs-Manifest, wenn die Umgebung nichts sagt', () => {
    expect(contractWith({}, {}, ['instanz-control', 'instanz-webseite']).ownApplications()).toEqual([
      'instanz-control',
      'instanz-webseite',
    ]);
  });

  it('werden von der Umgebung vor dem Manifest ueberstimmt und verdraengen es', () => {
    const k = contractWith(
      { CONTROL_COOLIFY_OWN_APPLICATIONS: ' instanz-eins , , instanz-zwei ,' },
      {},
      ['instanz-aus-manifest'],
    );
    expect(k.ownApplications()).toEqual(['instanz-eins', 'instanz-zwei']);
  });

  it('BLENDEN NICHTS AUS, wenn die Variable gesetzt, aber leer ist', () => {
    // Wer die Variable leer setzt, will alles sehen. Auf die Vorgabe
    // zurückzufallen wäre das Gegenteil dessen, was dasteht.
    expect(
      contractWith({ CONTROL_COOLIFY_OWN_APPLICATIONS: '' }, {}, ['x']).ownApplications(),
    ).toEqual([]);
  });
});

describe('Der Vertrag gilt JE APP', () => {
  const provisioning = (extra: object) => ({
    instanceDomainBase: 'a.example',
    instancePrefix: 'a',
    metricsPath: '/api/intern/kennzahlen',
    healthPath: '/api/health',
    instanceEnv: { A: '1' },
    ...extra,
  });
  const apps = {
    alt: { product: { slug: 'alt' }, provisioning: provisioning({}) },
    buch: {
      product: { slug: 'buch' },
      provisioning: provisioning({
        instanceDomainBase: 'b.example',
        instancePrefix: 'b',
        metricsPath: '/metrics',
        healthPath: '/up',
        instanceEnv: { B: '2' },
      }),
    },
  };
  const manifest = {
    apps: Object.values(apps),
    app: (slug: string) => (apps as Record<string, unknown>)[slug],
    provisioning: apps.alt.provisioning,
    admin: { provisioning: { ownApplications: [] } },
  } as unknown as ManifestService;
  const service = new InstanceContractService({ get: () => undefined } as unknown as ConfigService, manifest);

  it('liefert Host, Präfix, Pfade und Umgebung der App der Instanz — nicht der Standard-App', () => {
    expect(service.contract('buch')).toMatchObject({
      baseDomain: 'b.example',
      instancePrefix: 'b',
      metricsPath: '/metrics',
      healthPath: '/up',
    });
    expect(service.contract('alt')).toMatchObject({ baseDomain: 'a.example', instancePrefix: 'a' });
    expect(service.instanceEnvTemplates('buch')).toEqual({ B: '2' });
    expect(service.instanceEnvTemplates('alt')).toEqual({ A: '1' });
  });

  it('fällt bei einer unbekannten App NICHT auf die Standard-App zurück', () => {
    expect(service.contract('unbekannt').baseDomain).toBe(CONTRACT_PRESET.baseDomain);
    expect(service.contract('unbekannt').baseDomain).not.toBe('a.example');
  });

  it('kennt alle Präfixe der Apps für den Abgleich', () => {
    expect(service.instancePrefixes().sort()).toEqual(['a', 'b']);
  });
});

describe('Die Compose-Quelle je App', () => {
  const service = (apps: Record<string, object>) =>
    new InstanceContractService(
      { get: () => undefined } as unknown as ConfigService,
      { apps: [], app: (slug: string) => (apps[slug] ? { provisioning: apps[slug] } : undefined) } as unknown as ManifestService,
    );

  it('nimmt Git-URL als Repository, Pfad als Compose-Pfad; `repository` hat Vorrang', () => {
    const k = service({
      a: { composeSource: 'git@git.example.com:x/compose.git' },
      b: { composeSource: '/deploy/compose.yml', repository: 'git@a:b.git' },
      c: { repository: 'git@a:b.git', composeSource: 'git@c:d.git', composePath: '/c.yml' },
    });
    expect(k.source('a')).toEqual({ repository: 'git@git.example.com:x/compose.git', composePath: '/docker-compose.coolify.yml' });
    expect(k.source('b')).toEqual({ repository: 'git@a:b.git', composePath: '/deploy/compose.yml' });
    expect(k.source('c')).toEqual({ repository: 'git@a:b.git', composePath: '/c.yml' });
  });

  it('wirft bei unbekannter App oder fehlendem Repository, statt eine fremde Quelle zu nehmen', () => {
    const k = service({ leer: { composePath: '/x.yml' } });
    expect(() => k.source('gibtsnicht')).toThrow(/kein Manifest/);
    expect(() => k.source('leer')).toThrow(/repository/);
  });
});
