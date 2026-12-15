import {
  checkProvisioning,
  composeProjectFor,
  fillEnvTemplate,
  PROVISIONING_PRESET,
  UPDATES_PRESET,
} from './provisioning';

function run(raw: unknown) {
  const error: string[] = [];
  const value = checkProvisioning(raw, error);
  return { value, error };
}

describe('Manifest-Abschnitt provisioning', () => {
  it('Vorgaben sind gültig; metrics und setup-status sind ohne Angabe NICHT deklariert', () => {
    const { value, error } = run({});
    expect(error).toEqual([]);
    expect(value.metricsPath).toBeNull();
    expect(value.setupStatusPath).toBeNull();
    expect(value.healthPath).toBe(PROVISIONING_PRESET.healthPath);
  });

  it('liest das Tag-Muster der Updates und lehnt ein ungültiges ab', () => {
    expect(run({}).value.updates.tagPattern).toBe(UPDATES_PRESET.tagPattern);
    expect(run({ updates: { tagPattern: '^v2\\.' } }).value.updates.tagPattern).toBe('^v2\\.');
    expect(run({ updates: { tagPattern: '(' } }).error.length).toBeGreaterThan(0);
  });

  it('liest die Instanz-Vertragspfade', () => {
    const { value, error } = run({
      healthPath: '/gesund',
      metricsPath: '/zahlen',
      setupStatusPath: '/setup/stand',
    });
    expect(error).toEqual([]);
    expect(value).toMatchObject({ healthPath: '/gesund', metricsPath: '/zahlen', setupStatusPath: '/setup/stand' });
  });

  it('verlangt "/" am Anfang jedes Pfads', () => {
    const text = run({ healthPath: 'gesund', setupStatusPath: 'stand' }).error.join('\n');
    expect(text).toContain('provisioning.healthPath');
    expect(text).toContain('provisioning.setupStatusPath');
  });

  it('lehnt unbekannte Platzhalter im Hostmuster und in Env-Vorlagen ab', () => {
    expect(run({ subdomainPattern: '{slug}.{foo}' }).error.join()).toContain('{foo}');
    const text = run({ instanceEnv: { A: '{subdomian}', B: '{subdomain}' } }).error.join('\n');
    expect(text).toContain('provisioning.instanceEnv.A');
    expect(text).toContain('{subdomian}');
    expect(text).not.toContain('instanceEnv.B');
  });

  it('lässt im Hostmuster nur Hostzeichen und Platzhalter zu', () => {
    for (const bad of ['{slug}@evil.example/{base}', '{slug}.{base}/pfad', '{slug}:8080.{base}', '{slug} .{base}', 'http://{slug}.{base}']) {
      expect(run({ subdomainPattern: bad }).error.join()).toContain('subdomainPattern');
    }
    expect(run({ subdomainPattern: 'app-{slug}.{base}' }).error).toEqual([]);
  });

  it('lässt SETUP_TOKEN und METRICS_TOKEN nicht per Vorlage setzen', () => {
    const text = run({ instanceEnv: { SETUP_TOKEN: '{setupToken}', METRICS_TOKEN: 'x' } }).error.join('\n');
    expect(text).toContain('instanceEnv.SETUP_TOKEN');
    expect(text).toContain('instanceEnv.METRICS_TOKEN');
  });

  it('lehnt fest eingetragene Geheimnisse in instanceEnv ab, Platzhalter sind erlaubt', () => {
    const text = run({ instanceEnv: { API_TOKEN: 'abc123', DB_PASSWORD: 'x', MY_KEY: '{subdomain}', MODE: 'production' } }).error.join('\n');
    expect(text).toContain('instanceEnv.API_TOKEN');
    expect(text).toContain('instanceEnv.DB_PASSWORD');
    expect(text).not.toContain('instanceEnv.MY_KEY');
    expect(text).not.toContain('instanceEnv.MODE');
    const glued = run({
      instanceEnv: { APITOKEN: 'a1', CLIENTSECRET: 'a2', SMTPPASSWORD: 'a3', APIKEY: 'a4', DB_PASS: 'a5' },
    }).error.join('\n');
    for (const name of ['APITOKEN', 'CLIENTSECRET', 'SMTPPASSWORD', 'APIKEY', 'DB_PASS']) {
      expect(glued).toContain(`instanceEnv.${name}`);
    }
    // PASS und KEY nur als Wort: PASSKEY_RP_ID, KEYCLOAK_URL, MONKEY, COMPASS_MODE sind kein Geheimnis.
    const words = run({
      instanceEnv: { PASSKEY_RP_ID: 'example.com', KEYCLOAK_URL: 'https://sso.example.com', MONKEY: 'x', COMPASS_MODE: 'y' },
    });
    expect(words.error).toEqual([]);
  });

  it('fillEnvTemplate setzt alle vier Platzhalter ein', () => {
    expect(
      fillEnvTemplate('{subdomain}|{domain}|{setupToken}|{metricsToken}|{x}', {
        subdomain: 's',
        domain: 'd.test',
        setupToken: 'st',
        metricsToken: 'mt',
      }),
    ).toBe('s|d.test|st|mt|{x}');
  });
});

describe('Manifest-Abschnitt provisioning.backup', () => {
  it('ist ohne Angabe nicht deklariert (kein Sicherungsplan)', () => {
    const { value, error } = run({});
    expect(error).toEqual([]);
    expect(value.backup).toBeNull();
  });

  it('übernimmt Vorgaben für Dienst und Compose-Projekt', () => {
    const { value, error } = run({ backup: { dbName: 'app', dbUser: 'app' } });
    expect(error).toEqual([]);
    expect(value.backup).toEqual({
      dbServiceName: 'db',
      dbName: 'app',
      dbUser: 'app',
      sqliteService: null,
      sqlitePath: null,
      uploadsService: null,
      uploadsPath: null,
      composeProjectPattern: '{subdomain}',
    });
  });

  it('liest alle Felder', () => {
    const { value, error } = run({
      backup: {
        dbServiceName: 'postgres',
        dbName: 'crm',
        dbUser: 'crm_user',
        uploadsService: 'app',
        uploadsPath: '/app/uploads',
        composeProjectPattern: 'inst-{applicationId}',
      },
    });
    expect(error).toEqual([]);
    expect(value.backup).toMatchObject({ dbServiceName: 'postgres', uploadsPath: '/app/uploads' });
  });

  it('verlangt eine Datenquelle', () => {
    expect(run({ backup: {} }).error.join('\n')).toContain('genau eine Datenquelle');
  });

  it('verlangt dbName und dbUser gemeinsam', () => {
    expect(run({ backup: { dbName: 'app' } }).error.join('\n')).toContain('provisioning.backup.dbUser');
    expect(run({ backup: { dbUser: 'app' } }).error.join('\n')).toContain('provisioning.backup.dbName');
  });

  it('liest eine SQLite-Sicherung ohne Postgres-Angaben', () => {
    const { value, error } = run({
      backup: { sqliteService: 'web', sqlitePath: '/data/termind.db', uploadsService: 'web', uploadsPath: '/data' },
    });
    expect(error).toEqual([]);
    expect(value.backup).toMatchObject({ dbName: null, dbUser: null, sqliteService: 'web', sqlitePath: '/data/termind.db' });
  });

  it('verlangt sqliteService und sqlitePath gemeinsam, absolut, ohne ".." und als Dateipfad', () => {
    expect(run({ backup: { sqliteService: 'web' } }).error.join('\n')).toContain('provisioning.backup.sqlitePath');
    expect(run({ backup: { sqlitePath: '/data/a.db' } }).error.join('\n')).toContain('provisioning.backup.sqliteService');
    for (const bad of ['data/a.db', '/data/../a.db', '/data/', '/data/a b.db', '/data//a.db', '/data/./a.db', '/data/.', '/.']) {
      expect(run({ backup: { sqliteService: 'web', sqlitePath: bad } }).error.join('\n')).toContain('provisioning.backup.sqlitePath');
    }
    expect(run({ backup: { sqliteService: 'web/x', sqlitePath: '/data/a.db' } }).error.join('\n')).toContain('provisioning.backup.sqliteService');
  });

  it('lehnt bei SQLite nicht normalisierte uploadsPath ab', () => {
    for (const bad of ['/data//up', '/data/./up', '/data/.', '/.', '/', '/data/']) {
      const backup = { sqliteService: 'web', sqlitePath: '/data/a.db', uploadsService: 'web', uploadsPath: bad };
      expect(run({ backup }).error.join('\n')).toContain('provisioning.backup.uploadsPath');
    }
  });

  it('Postgres: wurzelgleiche uploadsPath werden abgelehnt', () => {
    for (const bad of ['/', '/.', '/./', '//']) {
      const { error } = run({ backup: { dbName: 'a', dbUser: 'b', uploadsService: 'app', uploadsPath: bad } });
      expect(error.join('\n')).toContain('provisioning.backup.uploadsPath');
    }
  });

  it('Postgres: uploadsPath mit abschliessendem / oder Leerzeichen bleibt gueltig (wie auf main)', () => {
    for (const ok of ['/app/uploads/', '/app/My Uploads']) {
      const { value, error } = run({ backup: { dbName: 'a', dbUser: 'b', uploadsService: 'app', uploadsPath: ok } });
      expect(error).toEqual([]);
      expect(value.backup).toMatchObject({ uploadsPath: ok });
    }
  });

  it('lehnt Postgres und SQLite zugleich ab', () => {
    const text = run({ backup: { dbName: 'a', dbUser: 'b', sqliteService: 'web', sqlitePath: '/data/a.db' } }).error.join('\n');
    expect(text).toContain('genau eine Datenquelle');
  });

  it('verlangt Upload-Dienst und -Pfad gemeinsam, absolut und ohne ".."', () => {
    expect(run({ backup: { dbName: 'a', dbUser: 'b', uploadsService: 'app' } }).error.join()).toContain(
      'gehören zusammen',
    );
    expect(
      run({ backup: { dbName: 'a', dbUser: 'b', uploadsService: 'app', uploadsPath: 'rel/pfad' } }).error.join(),
    ).toContain('uploadsPath');
    expect(
      run({ backup: { dbName: 'a', dbUser: 'b', uploadsService: 'app', uploadsPath: '/a/../b' } }).error.join(),
    ).toContain('uploadsPath');
  });

  it('lehnt Namen mit Leerzeichen/Shell-Zeichen und unbekannte Platzhalter ab', () => {
    expect(run({ backup: { dbName: 'a b', dbUser: 'x' } }).error.join()).toContain('dbName');
    expect(run({ backup: { dbName: 'a;rm', dbUser: 'x' } }).error.join()).toContain('dbName');
    expect(
      run({ backup: { dbName: 'a', dbUser: 'b', composeProjectPattern: '{slug}' } }).error.join(),
    ).toContain('{slug}');
    expect(
      run({ backup: { dbName: 'a', dbUser: 'b', composeProjectPattern: 'fest' } }).error.join(),
    ).toContain('muss {subdomain} oder {applicationId}');
  });

  it('composeProjectFor setzt ein oder meldet fehlende Anwendungs-ID', () => {
    expect(composeProjectFor('{subdomain}', { subdomain: 'x', applicationId: null })).toBe('x');
    expect(composeProjectFor('p-{applicationId}', { subdomain: 'x', applicationId: 'abc' })).toBe('p-abc');
    expect(composeProjectFor('p-{applicationId}', { subdomain: 'x', applicationId: null })).toBeNull();
  });

  it('Vertrag 1 ist die Vorgabe; Vertrag 2 bringt den Organisationspfad mit; andere Werte und Pfade ohne "/" werden abgelehnt', () => {
    expect(run({}).value).toMatchObject({ contract: 1, organisationPath: '/api/organisation' });
    expect(run({ contract: 2, organisationPath: '/api/org' })).toMatchObject({ error: [], value: { contract: 2, organisationPath: '/api/org' } });
    expect(run({ contract: 3 }).error.length).toBeGreaterThan(0);
    expect(run({ contract: 2, organisationPath: 'api/org' }).error.length).toBeGreaterThan(0);
  });

  it('reserviert die Namen der Organisationsvariablen für die Verwaltung', () => {
    expect(run({ instanceEnv: { ORGANISATION_SIGNING_KEY: 'x' } }).error.length).toBeGreaterThan(0);
  });
});
