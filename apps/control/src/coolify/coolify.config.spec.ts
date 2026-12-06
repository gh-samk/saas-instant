import type { ConfigService } from '@nestjs/config';
import type { ManifestService } from '../manifest/manifest.service';
import { CoolifyConfigService, isSimpleValue, PRESETS } from './coolify.config';

/**
 * ===========================================================================
 * DER BEFUND VOM 08.09.2026
 * ===========================================================================
 *
 * Das Anlegen jeder Kundeninstanz scheiterte am ersten Coolify-Aufruf:
 *
 *     422 — git_branch: The git branch contains invalid characters.
 *
 * Ursache war KEIN falsch gesetzter Wert, sondern eine Namenskollision:
 * Coolify spritzt in jeden Container, den es verwaltet, eigene Variablen mit
 * dem Praefix `COOLIFY_`. Im laufenden Container stand
 *
 *     COOLIFY_BRANCH = '"main"'
 *
 * mit Anfuehrungszeichen IM Wert. Unsere Konfiguration hiess genauso und las
 * damit Coolifys Wert statt ihres eigenen.
 */
function coolifyConfig(values: Record<string, string>): CoolifyConfigService {
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  return new CoolifyConfigService(config);
}

describe('Der Praefix COOLIFY_ gehoert Coolify', () => {
  it('liest COOLIFY_BRANCH NICHT — auch wenn er dasteht', () => {
    const k = coolifyConfig({ COOLIFY_TOKEN: 't', COOLIFY_BRANCH: '"main"' });
    expect(k.read()?.branch).toBe(PRESETS.branch);
  });

  it('nimmt CONTROL_COOLIFY_BRANCH', () => {
    const k = coolifyConfig({ COOLIFY_TOKEN: 't', CONTROL_COOLIFY_BRANCH: 'pilot' });
    expect(k.read()?.branch).toBe('pilot');
  });

  it('laesst die Anbindung aus, wenn der eigene Branchname unbrauchbar ist', () => {
    // Lieber sichtbar aus als eine Anfrage, die Coolify mit 422 abweist —
    // dieselbe Haltung wie beim fehlenden Token.
    const k = coolifyConfig({ COOLIFY_TOKEN: 't', CONTROL_COOLIFY_BRANCH: 'main; rm -rf' });
    expect(k.read()).toBeNull();
  });

  it('bevorzugt den eigenen Namen vor dem alten', () => {
    const k = coolifyConfig({
      COOLIFY_TOKEN: 'alt',
      CONTROL_COOLIFY_TOKEN: 'neu',
      COOLIFY_PROJECT_UUID: 'alt-projekt',
      CONTROL_COOLIFY_PROJECT_UUID: 'neu-projekt',
    });
    expect(k.read()?.token).toBe('neu');
    expect(k.read()?.projectUuid).toBe('neu-projekt');
  });

  it('faellt fuer die uebrigen Namen auf den alten zurueck', () => {
    // Sonst stuende eine bestehende Installation nach dem Ausrollen still.
    const k = coolifyConfig({ COOLIFY_TOKEN: 't', COOLIFY_SERVER_UUID: 'server-alt' });
    expect(k.read()?.serverUuid).toBe('server-alt');
  });
});

describe('Die Coolify-Falle bleibt gefangen', () => {
  /**
   * Coolify legt fuer JEDE in der Compose-Datei erwaehnte Variable einen
   * Eintrag an — und nimmt bei `${VAR:?Meldung}` DIE MELDUNG als Wert. Am
   * 06.09.2026 stand so ein ganzer Satz als Datenbankpasswort in der
   * laufenden Verwaltung. Fuer die API-Adresse faellt derselbe Fall hier auf.
   */
  it('laesst die Anbindung aus, wenn die API-Adresse ein Satz ist', () => {
    const k = coolifyConfig({
      COOLIFY_TOKEN: 't',
      CONTROL_COOLIFY_API_URL: 'CONTROL_COOLIFY_API_URL muss gesetzt sein',
    });
    expect(k.read()).toBeNull();
  });

  it('nimmt eine echte Adresse an', () => {
    const k = coolifyConfig({
      COOLIFY_TOKEN: 't',
      CONTROL_COOLIFY_API_URL: 'http://host.docker.internal:8000/api/v1',
    });
    expect(k.read()?.apiUrl).toBe('http://host.docker.internal:8000/api/v1');
  });
});

describe('Werte werden geprüft, bevor sie hinausgehen', () => {
  it('erkennt brauchbare von unbrauchbaren Werten', () => {
    expect(isSimpleValue('main')).toBe(true);
    expect(isSimpleValue('release/2026-09')).toBe(true);
    expect(isSimpleValue('v1.2.3')).toBe(true);
    expect(isSimpleValue('"main"')).toBe(false);
    expect(isSimpleValue('main branch')).toBe(false);
    expect(isSimpleValue('')).toBe(false);
  });
});

describe('Die Compose-Quelle', () => {
  function withManifest(values: Record<string, string>, provisioning: object) {
    const config = { get: (name: string) => values[name] } as unknown as ConfigService;
    const manifest = { provisioning } as unknown as ManifestService;
    return new CoolifyConfigService(config, manifest);
  }

  it('nimmt die Compose-Quelle: Git-URL als Repository, Pfad als Compose-Pfad', () => {
    const env = { CONTROL_COOLIFY_TOKEN: 't', CONTROL_COOLIFY_PROJECT_UUID: 'p', CONTROL_COOLIFY_SERVER_UUID: 's', CONTROL_COOLIFY_DEPLOY_KEY_UUID: 'k' };
    const url = withManifest(env, { composeSource: 'git@git.example.com:x/compose.git' }).read();
    expect(url?.repository).toBe('git@git.example.com:x/compose.git');
    const path = withManifest(env, { composeSource: '/deploy/compose.yml', repository: 'git@a:b.git' }).read();
    expect(path?.repository).toBe('git@a:b.git');
    expect(path?.composePath).toBe('/deploy/compose.yml');
    // `repository` hat Vorrang vor `composeSource`.
    expect(withManifest(env, { repository: 'git@a:b.git', composeSource: 'git@c:d.git' }).read()?.repository).toBe('git@a:b.git');
  });
});
