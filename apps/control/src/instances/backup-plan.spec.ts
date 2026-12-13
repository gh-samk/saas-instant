import { agentInstanceFor } from './backup-plan';

const base = {
  dbServiceName: 'db',
  dbName: null,
  dbUser: null,
  sqliteService: null,
  sqlitePath: null,
  uploadsService: null,
  uploadsPath: null,
  composeProjectPattern: '{subdomain}',
};
const instance = { subdomain: 'kunde1', providerRef: 'ref-1' };

describe('agentInstanceFor — Datenquelle der Instanz', () => {
  it('Postgres: unverändert (Rückwärtskompatibilität), ohne SQLite-Felder', () => {
    expect(agentInstanceFor({ ...base, dbName: 'app', dbUser: 'app' }, instance)).toEqual({
      subdomain: 'kunde1',
      composeProject: 'kunde1',
      dbService: 'db',
      dbName: 'app',
      dbUser: 'app',
    });
  });

  it('SQLite: sqliteService/sqlitePath statt der Postgres-Felder, Uploads optional dazu', () => {
    expect(
      agentInstanceFor(
        { ...base, sqliteService: 'web', sqlitePath: '/data/termind.db', uploadsService: 'web', uploadsPath: '/data' },
        instance,
      ),
    ).toEqual({
      subdomain: 'kunde1',
      composeProject: 'kunde1',
      sqliteService: 'web',
      sqlitePath: '/data/termind.db',
      uploadsService: 'web',
      uploadsPath: '/data',
    });
  });
});
