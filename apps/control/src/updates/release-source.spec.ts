import { compareVersions, isHttpsRepository, realLsRemote, releaseTags, updateAvailable } from './release-source';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const lines = (...tags: string[]) => tags.map((t) => `${SHA}\trefs/tags/${t}`).join('\n') + '\n';
const DEFAULT = '^v\\d+\\.\\d+\\.\\d+$';

describe('releaseTags', () => {
  it('liefert die Release-Tags, neueste zuerst — numerisch, nicht alphabetisch', () => {
    expect(releaseTags(lines('v1.2.0', 'v1.10.0', 'v1.9.3', 'v0.9.0'), DEFAULT)).toEqual(['v1.10.0', 'v1.9.3', 'v1.2.0', 'v0.9.0']);
  });

  it('übergeht Vorabversionen und fremde Tags', () => {
    expect(releaseTags(lines('v2.0.0-rc1', 'v2.0.0-beta.2', 'nightly', 'v1.0', 'v1.0.0'), DEFAULT)).toEqual(['v1.0.0']);
  });

  it('übergeht übermäßig lange Tag-Namen, ohne sie zu prüfen', () => {
    expect(releaseTags(lines(`v1.${'0'.repeat(60)}.0`, 'v1.0.0'), DEFAULT)).toEqual(['v1.0.0']);
  });

  it('gibt bei keinen Tags eine leere Liste', () => {
    expect(releaseTags('', DEFAULT)).toEqual([]);
    expect(releaseTags(lines(), DEFAULT)).toEqual([]);
  });

  it('wendet das Muster des Manifests an, ohne die Form vX.Y.Z aufzugeben', () => {
    expect(releaseTags(lines('v1.2.0', 'v2.0.0', 'release-9'), '^v2\\.')).toEqual(['v2.0.0']);
    expect(releaseTags(lines('release-9'), '^release-')).toEqual([]);
  });
});

describe('Versionsvergleich', () => {
  it('vergleicht numerisch', () => {
    expect(compareVersions('v1.10.0', 'v1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('v1.0.0', 'v1.0.0')).toBe(0);
  });

  it('meldet ein Update, wenn die Instanz noch dem Standard-Branch folgt oder älter ist', () => {
    expect(updateAvailable(null, 'v1.0.0')).toBe(true);
    expect(updateAvailable('v1.0.0', 'v1.1.0')).toBe(true);
    expect(updateAvailable('v1.1.0', 'v1.1.0')).toBe(false);
    expect(updateAvailable('v1.2.0', 'v1.1.0')).toBe(false);
    expect(updateAvailable('v1.0.0', null)).toBe(false);
    expect(updateAvailable(null, null)).toBe(false);
  });
});

describe('Release-Quelle: nur öffentliches https', () => {
  it('nimmt https ohne Zugangsdaten an', () => {
    expect(isHttpsRepository('https://github.com/org/app.git')).toBe(true);
  });

  it.each(['git@github.com:org/app.git', 'ssh://git@github.com/org/app.git', 'http://example.com/a.git', 'https://user:pw@example.com/a.git', 'file:///tmp/repo', '--upload-pack=x', ''])(
    'lehnt %s ab',
    (value) => {
      expect(isHttpsRepository(value)).toBe(false);
    },
  );

  it('ruft für eine andere Adresse gar kein git auf', async () => {
    await expect(realLsRemote('git@github.com:org/app.git')).rejects.toThrow('https');
  });
});
