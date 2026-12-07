import { CoolifyHttpClient, domainsFrom, listFrom, scrubBody } from './coolify.client';
import type { CoolifyConfig } from './coolify.config';

const CONFIG: CoolifyConfig = {
  apiUrl: 'https://coolify.test/api/v1',
  token: 'geheim',
  projectUuid: 'p',
  serverUuid: 's',
  deployKeyUuid: 'k',
  branch: 'main',
  environmentName: 'production',
};

function withResponse(status: number, body: unknown): CoolifyHttpClient {
  globalThis.fetch = jest.fn().mockResolvedValue({
    status,
    ok: status >= 200 && status < 300,
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as never;
  return new CoolifyHttpClient(CONFIG);
}

describe('listFrom — welche Antwortformen als Liste gelten ([K2])', () => {
  it('liest das nackte Array', () => {
    expect(listFrom([{ uuid: 'a' }])).toEqual([{ uuid: 'a' }]);
    expect(listFrom([])).toEqual([]);
  });

  it('liest die paginierte Form `{ data: [...] }`', () => {
    expect(listFrom({ data: [{ uuid: 'a' }] })).toEqual([{ uuid: 'a' }]);
    expect(listFrom({ data: [] })).toEqual([]);
  });

  it('gibt für jede andere Form null zurück — das ist ein Ausfall', () => {
    expect(listFrom(null)).toBeNull();
    expect(listFrom('etwas')).toBeNull();
    expect(listFrom({ items: [] })).toBeNull();
    expect(listFrom({ message: 'Unauthenticated.' })).toBeNull();
    expect(listFrom({ data: { uuid: 'a' } })).toBeNull();
  });
});

describe('setVersion() — Release-Tag als Quelle', () => {
  const oldFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = oldFetch;
  });

  it('setzt den Tag als Branch per PATCH; null heißt der Standard-Branch', async () => {
    const client = withResponse(200, {});
    await client.setVersion('u1', 'v1.2.0');
    await client.setVersion('u1', null);
    const calls = (globalThis.fetch as jest.Mock).mock.calls as [string, { method: string; body: string }][];
    expect(calls[0]?.[0]).toBe('https://coolify.test/api/v1/applications/u1');
    expect(calls[0]?.[1].method).toBe('PATCH');
    expect(JSON.parse(calls[0]?.[1].body ?? '{}')).toEqual({ git_branch: 'v1.2.0' });
    expect(JSON.parse(calls[1]?.[1].body ?? '{}')).toEqual({ git_branch: 'main' });
  });

  it('legt neue Anwendungen auf dem Tag an', async () => {
    const client = withResponse(201, { uuid: 'neu' });
    await client.createApplication({ name: 'n', environment: {}, source: { repository: 'r', composePath: '/c.yml' }, version: 'v2.0.0' });
    const body = JSON.parse(((globalThis.fetch as jest.Mock).mock.calls[0] as [string, { body: string }])[1].body) as Record<string, unknown>;
    expect(body['git_branch']).toBe('v2.0.0');
  });
});

describe('createApplication() — öffentlich oder mit Deploy-Key', () => {
  const oldFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = oldFetch;
  });

  const create = (repository: string, deployKeyUuid = 'k') => {
    withResponse(201, { uuid: 'neu' });
    return new CoolifyHttpClient({ ...CONFIG, deployKeyUuid }).createApplication({
      name: 'n',
      environment: {},
      source: { repository, composePath: '/c.yml' },
    });
  };
  const lastCall = () => (globalThis.fetch as jest.Mock).mock.calls[0] as [string, { body: string }];

  it('legt ein https-Repository über /applications/public ohne private_key_uuid an', async () => {
    await create('https://github.com/org/x.git');
    const [url, init] = lastCall();
    expect(url).toBe('https://coolify.test/api/v1/applications/public');
    expect(JSON.parse(init.body)).toEqual({
      project_uuid: 'p',
      server_uuid: 's',
      environment_name: 'production',
      git_repository: 'https://github.com/org/x.git',
      git_branch: 'main',
      build_pack: 'dockercompose',
      docker_compose_location: '/c.yml',
      name: 'n',
      instant_deploy: false,
    });
  });

  it('nimmt für git@ weiter /applications/private-deploy-key mit private_key_uuid', async () => {
    await create('git@github.com:org/x.git');
    const [url, init] = lastCall();
    expect(url).toBe('https://coolify.test/api/v1/applications/private-deploy-key');
    expect((JSON.parse(init.body) as Record<string, unknown>)['private_key_uuid']).toBe('k');
  });

  it('wirft für git@ ohne Deploy-Key, bevor Coolify gerufen wird', async () => {
    await expect(create('git@github.com:org/x.git', '')).rejects.toThrow('CONTROL_COOLIFY_DEPLOY_KEY_UUID');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('behandelt https mit Zugangsdaten als privat: ohne Deploy-Key kein Aufruf', async () => {
    await expect(create('https://user:pw@github.com/org/x.git', '')).rejects.toThrow('CONTROL_COOLIFY_DEPLOY_KEY_UUID');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('applications() — eine unerwartete Form ist kein leerer Bestand', () => {
  const oldFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = oldFetch;
  });

  it('liest die Liste aus dem nackten Array', async () => {
    const client = withResponse(200, [
      {
        uuid: 'u1',
        name: 'instanz-musterverein',
        status: 'running',
        docker_compose_domains: [{ name: 'web', domain: 'https://musterverein.example.com' }],
      },
    ]);

    const applications = await client.applications();

    expect(applications).toHaveLength(1);
    expect(applications[0].domains).toContain('musterverein.example.com');
  });

  it('liest die Liste auch aus der paginierten Form', async () => {
    const client = withResponse(200, {
      data: [
        {
          uuid: 'u1',
          name: 'instanz-musterverein',
          status: 'running',
          docker_compose_domains: '[{"name":"web","domain":"https://musterverein.example.com"}]',
        },
      ],
    });

    const applications = await client.applications();

    expect(applications).toHaveLength(1);
    expect(applications[0].domains).toContain('musterverein.example.com');
  });

  it('WIRFT bei einer unbekannten Form, statt einen leeren Bestand zu melden', async () => {
    // DER FALL, DER DEN DATENVERLUST ERZEUGT HÄTTE: 200, aber keine Liste.
    // Eine leere Liste hiesse „die Subdomain ist frei" — und das Anlegen
    // überschriebe ein bestehendes Deployment.
    const client = withResponse(200, { message: 'Unauthenticated.' });

    await expect(client.applications()).rejects.toThrow(/keine lesbare Liste/);
  });

  it('wirft auch bei einer leeren Antwort', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      text: () => Promise.resolve(''),
    }) as never;
    const client = new CoolifyHttpClient(CONFIG);

    await expect(client.applications()).rejects.toThrow(/keine lesbare Liste/);
  });

  it('meldet eine wirklich leere Liste als leer — kein Fehlalarm', async () => {
    const client = withResponse(200, []);
    await expect(client.applications()).resolves.toEqual([]);
  });
});

describe('domainsFrom', () => {
  it('liest Domänen aus Liste, Objekt und JSON-Zeichenkette', () => {
    expect(domainsFrom([{ domain: 'https://a.example.com' }])).toContain(
      'a.example.com',
    );
    expect(domainsFrom('[{"domain":"https://b.example.com"}]')).toContain(
      'b.example.com',
    );
    expect(domainsFrom(null)).toEqual([]);
  });
});

/**
 * Regressionstest: Coolify hat den Stop-Endpunkt von GET auf POST umgestellt.
 * Gegen 4.3.17 antwortet ein GET mit 405 („This endpoint has changed to a POST
 * request") — das Archivieren waere still gescheitert. Es ist neben dem
 * Anlegen die einzige erlaubte Schreiboperation gegen eine Kundeninstanz (R1).
 */
describe('stopApplication spricht POST', () => {
  it('ruft den Stop-Endpunkt mit POST auf, nicht mit GET', async () => {
    const client = withResponse(200, {});
    await client.stopApplication('abc123');

    const [url, options] = (globalThis.fetch as jest.Mock).mock.calls[0] as [
      string,
      { method: string },
    ];
    expect(options.method).toBe('POST');
    expect(url).toContain('/applications/abc123/stop');
  });
});

describe('setEnvironmentVariable — anlegen, und wenn es sie schon gibt: ändern', () => {
  const oldFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = oldFetch;
  });

  function withOutcome(...respond: { status: number; body: unknown }[]) {
    const fetchMock = jest.fn();
    for (const a of respond) {
      fetchMock.mockResolvedValueOnce({
        status: a.status,
        ok: a.status >= 200 && a.status < 300,
        text: () => Promise.resolve(JSON.stringify(a.body)),
      });
    }
    globalThis.fetch = fetchMock as never;
    return { client: new CoolifyHttpClient(CONFIG), fetchMock };
  }

  it('legt per POST an, wenn es die Variable noch nicht gibt — und nur das', async () => {
    const { client, fetchMock } = withOutcome({ status: 201, body: { uuid: 'e1' } });
    await client.setEnvironmentVariable('app', 'SMTP_HOST', 'mail.test');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
  });

  it('ändert per PATCH, wenn Coolify „gibt es schon" (409) antwortet', async () => {
    const sha = 'a'.repeat(40);
    const { client, fetchMock } = withOutcome(
      { status: 409, body: { message: 'Environment variable already exists. Use PATCH request to update it.' } },
      { status: 201, body: { uuid: 'e1' } },
    );
    await client.setEnvironmentVariable('app', 'SOURCE_COMMIT', sha);
    expect(fetchMock.mock.calls.map((c) => c[1].method)).toEqual(['POST', 'PATCH']);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      key: 'SOURCE_COMMIT',
      value: sha,
      is_preview: false,
    });
  });

  it('wirft bei jedem anderen Fehler, statt still weiterzumachen', async () => {
    const { client } = withOutcome({ status: 422, body: { message: 'kaputt' } });
    await expect(client.setEnvironmentVariable('app', 'X', 'y')).rejects.toThrow(/422/);
  });

  it('gibt einen zurückgespiegelten Geheimniswert NICHT in der Fehlermeldung weiter', async () => {
    const secret = 'geheimer-wert-0123456789';
    const { client } = withOutcome({
      status: 422,
      body: { message: `The value ${secret} is invalid.` },
    });
    const error = await client.setEnvironmentVariable('app', 'JWT_SECRET', secret).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/422/);
    expect((error as Error).message).not.toContain(secret);
  });
});

describe('getDeployment liefert den ausgecheckten Commit', () => {
  const oldFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = oldFetch;
  });

  it('übernimmt einen echten Commit', async () => {
    const sha = 'a09027da1a6a6cb1b5e9df60dfa2373d92967b17';
    const client = withResponse(200, { status: 'finished', commit: sha });
    expect(await client.getDeployment('d1')).toEqual({ uuid: 'd1', status: 'finished', commit: sha });
  });

  it.each(['HEAD', '', null, 'abc123'])('macht aus %p keinen Commit', async (value) => {
    const client = withResponse(200, { status: 'finished', commit: value });
    expect((await client.getDeployment('d1')).commit).toBeNull();
  });
});

describe('deleteApplication() — die einzige Löschung gegen Coolify', () => {
  const oldFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = oldFetch;
  });

  it('schickt DELETE auf /applications/{uuid} und verlangt die Volumes mit', async () => {
    const client = withResponse(200, { message: 'Application deletion request queued.' });
    await client.deleteApplication('abc123', true);
    const [url, init] = (globalThis.fetch as jest.Mock).mock.calls[0] as [string, { method: string }];
    expect(init.method).toBe('DELETE');
    expect(url).toMatch(/^https:\/\/coolify\.test\/api\/v1\/applications\/abc123\?/);
    expect(url).toContain('delete_volumes=true');
  });

  it('kann die Volumes auch behalten', async () => {
    const client = withResponse(200, {});
    await client.deleteApplication('abc123', false);
    expect(((globalThis.fetch as jest.Mock).mock.calls[0] as [string])[0]).toContain('delete_volumes=false');
  });

  it('gilt 404 als schon erledigt', async () => {
    const client = withResponse(404, { message: 'Application not found.' });
    await expect(client.deleteApplication('weg', true)).resolves.toBeUndefined();
  });

  it('wirft bei fehlendem Löschrecht des Tokens (403), mit dem Grund', async () => {
    const client = withResponse(403, { message: 'You are not allowed to perform this action.' });
    await expect(client.deleteApplication('abc123', true)).rejects.toThrow(/403.*not allowed/);
  });

  it('maskiert die UUID im Pfad (kein Pfadausbruch)', async () => {
    const client = withResponse(200, {});
    await client.deleteApplication('../servers/1', true);
    expect(((globalThis.fetch as jest.Mock).mock.calls[0] as [string])[0]).toContain('/applications/..%2Fservers%2F1?');
  });
});

describe('scrubBody — Geheimnisse der Anfrage im Fehlerrumpf', () => {
  const secrets = ['ab/cd+efghij==', 'pa"ss"word1'];

  it('säubert die rohe Form', () => {
    expect(scrubBody('Wert ab/cd+efghij== ist ungültig', secrets)).not.toContain('efghij');
  });

  it('säubert die JSON-geschriebene Form (\\/ und \\")', () => {
    const body = '{"message":"ab\\/cd+efghij== und pa\\"ss\\"word1"}';
    const out = scrubBody(body, secrets);
    expect(out).not.toContain('efghij');
    expect(out).not.toContain('word1');
  });

  it('säubert auch Text, der erst nach dem Dekodieren zum Geheimnis wird', () => {
    const body = '{"message":"ab\\u002fcd+efghij=="}';
    expect(scrubBody(body, secrets)).not.toContain('efghij');
  });
});
