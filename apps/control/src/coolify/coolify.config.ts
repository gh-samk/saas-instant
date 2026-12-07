import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sanitize } from '../instances/instance-contract.service';

/**
 * Alles, was die Coolify-Anbindung aus der Umgebung braucht — an EINER Stelle,
 * damit „ist das konfiguriert?" eine einzige Antwort hat.
 *
 * Rangfolge je Wert: Umgebungsvariable, dann Manifest (Abschnitt
 * `provisioning`), dann neutrale Vorgabe. Projekt und Server gehören zur
 * Coolify-Installation des Betreibers und haben deshalb KEINE Vorgabe; ohne
 * sie scheitert das Anlegen einer Instanz sichtbar in Coolify. Der Deploy-Key
 * ist nur für private Repositories (git@/ssh) nötig.
 * Der anbieterunabhängige Instanz-Vertrag (Domäne, Pfade, Versanddaten) steht
 * in `instances/instance-contract.service.ts`.
 */
export interface CoolifyConfig {
  apiUrl: string;
  token: string;
  projectUuid: string;
  serverUuid: string;
  deployKeyUuid: string;
  branch: string;
  environmentName: string;
}

export const PRESETS = {
  apiUrl: 'http://localhost:8000/api/v1',
  // Projekt, Server und Deploy-Key gehören zur Coolify-Installation des
  // Betreibers: keine Vorgabe (leer = nicht gesetzt). Der Deploy-Key wird nur
  // für private Repositories (git@/ssh) gebraucht.
  projectUuid: '',
  serverUuid: '',
  deployKeyUuid: '',
  branch: 'main',
  environmentName: 'production',
} as const;

@Injectable()
export class CoolifyConfigService {
  private readonly logger = new Logger(CoolifyConfigService.name);

  constructor(
    private readonly config: ConfigService,
  ) {}

  /**
   * Die Konfiguration — oder `null`, wenn kein API-Token vorliegt.
   *
   * OHNE TOKEN KEINE ANBINDUNG, und zwar sichtbar: Der Instanz-Bereich
   * antwortet dann mit einem fachlichen Fehler statt mit einer stillen
   * Wirkungslosigkeit. Dasselbe Muster wie `CONTROL_INQUIRY_KEY` —
   * eine vergessene Variable soll auffallen, nicht durchrutschen.
   */
  /**
   * =====================================================================
   * DER PRÄFIX `COOLIFY_` GEHÖRT COOLIFY, NICHT UNS
   * =====================================================================
   *
   * Coolify spritzt in JEDEN Container, den es verwaltet, eigene Variablen
   * mit genau diesem Präfix: `COOLIFY_BRANCH`, `COOLIFY_URL`,
   * `COOLIFY_FQDN`, `COOLIFY_CONTAINER_NAME`, `COOLIFY_RESOURCE_UUID`.
   * Unsere Konfiguration hiess genauso — und las damit fremde Werte.
   *
   * GEMESSEN am 08.09.2026 im laufenden Container:
   *
   *     COOLIFY_BRANCH = '"main"'
   *
   * MIT Anführungszeichen IM Wert. Daraus wurde `git_branch: "\"main\""`,
   * und Coolify wies die eigene Anfrage ab: „The git branch contains
   * invalid characters." Das Anlegen jeder Kundeninstanz scheiterte am
   * ersten Aufruf — ohne dass irgendein Wert falsch gesetzt gewesen wäre.
   *
   * DESHALB `CONTROL_COOLIFY_*`, wie alles andere in dieser Anwendung auch
   * (`CONTROL_APP_URL`, `CONTROL_CONFIG_KEY`, …). Der alte Name bleibt als
   * Rückfallebene, damit eine bestehende Installation nicht stehenbleibt —
   * aber er wird gemeldet, und er wird ENTWERTET, wo Coolify ihn selbst
   * belegt.
   */
  private value(name: string, coolifyOccupied = false): string | undefined {
    const own = sanitize(this.config.get<string>(`CONTROL_COOLIFY_${name}`));
    if (own !== undefined) return own;
    if (coolifyOccupied) {
      // NICHT auf den alten Namen zurückfallen: Was dort steht, hat Coolify
      // hineingeschrieben, nicht die Betreiberin. Ein fremder Wert ist
      // schlechter als gar keiner — die Vorgabe greift.
      return undefined;
    }
    const old = sanitize(this.config.get<string>(`COOLIFY_${name}`));
    if (old !== undefined) {
      this.logger.warn(
        `COOLIFY_${name} ist gesetzt. Dieser Präfix gehört Coolify selbst; ` +
          `bitte auf CONTROL_COOLIFY_${name} umstellen.`,
      );
    }
    return old;
  }

  read(): CoolifyConfig | null {
    const token = this.value('TOKEN');
    if (!token) {
      this.logger.warn(
        'COOLIFY_TOKEN ist nicht gesetzt — die Instanzverwaltung kann weder ' +
          'anlegen noch archivieren noch abgleichen. Lesende Ansichten und ' +
          'die Kennzahlen-Abfrage arbeiten unverändert weiter.',
      );
      return null;
    }
    // `true` = Coolify belegt diesen Namen selbst, der alte gilt nicht mehr.
    const branch = this.value('BRANCH', true) ?? PRESETS.branch;
    if (!isSimpleValue(branch)) {
      this.logger.error(
        `CONTROL_COOLIFY_BRANCH ist kein gültiger Branchname: ${branch}. ` +
          'Die Instanzverwaltung bleibt aus, statt Coolify eine Anfrage zu ' +
          'schicken, die es ablehnt.',
      );
      return null;
    }

    // DIE COOLIFY-FALLE, IN EINER PRUEFUNG FESTGEHALTEN: Coolify legt fuer
    // jede in der Compose-Datei erwaehnte Variable einen Eintrag an und nimmt
    // bei `${VAR:?Meldung}` DIE MELDUNG als Wert. In der Verwaltung stand so
    // schon einmal ein ganzer Satz als Datenbankpasswort (06.09.2026). Eine
    // API-Adresse, die kein `http` ist, ist genau dieser Fall — und sie soll
    // hier auffallen, nicht beim ersten Kunden.
    const apiUrl = this.value('API_URL') ?? PRESETS.apiUrl;
    if (!/^https?:\/\//.test(apiUrl)) {
      this.logger.error(
        `CONTROL_COOLIFY_API_URL ist keine Adresse: ${apiUrl}. Die ` +
          'Instanzverwaltung bleibt aus.',
      );
      return null;
    }

    const missing = (
      [
        ['PROJECT_UUID', this.value('PROJECT_UUID')],
        ['SERVER_UUID', this.value('SERVER_UUID')],
      ] as const
    )
      .filter(([, value]) => value === undefined)
      .map(([name]) => `CONTROL_COOLIFY_${name}`);
    if (missing.length > 0) {
      this.logger.warn(
        `Nicht gesetzt: ${missing.join(', ')}. Ohne diese Werte lehnt Coolify ` +
          'das Anlegen einer Instanz ab.',
      );
    }

    if (this.value('DEPLOY_KEY_UUID') === undefined) {
      this.logger.log(
        'CONTROL_COOLIFY_DEPLOY_KEY_UUID ist nicht gesetzt — nur für private ' +
          'Repositories (git@/ssh) nötig, https-Repositories brauchen ihn nicht.',
      );
    }

    return {
      token,
      apiUrl,
      projectUuid: this.value('PROJECT_UUID') ?? PRESETS.projectUuid,
      serverUuid: this.value('SERVER_UUID') ?? PRESETS.serverUuid,
      deployKeyUuid: this.value('DEPLOY_KEY_UUID') ?? PRESETS.deployKeyUuid,
      branch,
      environmentName: this.value('UMGEBUNG') ?? PRESETS.environmentName,
    };
  }
}

/**
 * Taugt der Wert als Branch- oder Pfadangabe gegenüber Coolify?
 *
 * Bewusst eine ERLAUBNISLISTE. Coolify prüft dasselbe und antwortet sonst mit
 * `422 „The git branch contains invalid characters."` — nur eben erst beim
 * Anlegen einer Kundeninstanz, im ungünstigsten Augenblick. Hier fällt es
 * beim Start auf.
 */
export function isSimpleValue(value: string): boolean {
  return /^[A-Za-z0-9._\/-]+$/.test(value);
}
