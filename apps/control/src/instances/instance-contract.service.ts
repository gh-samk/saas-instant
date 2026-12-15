import { Global, Injectable, Module, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { baseUrl } from '../common/base-url';
import { ManifestService } from '../manifest/manifest.service';
import { PROVISIONING_PRESET, UPDATES_PRESET } from '../manifest/sections/provisioning';
import { isHttpsRepository } from '../updates/release-source';

/**
 * Der INSTANZ-VERTRAG: alles, was die Verwaltung über die Adressierung und
 * die Schnittstelle ihrer Instanzen wissen muss. Anbieterunabhängig; gespeist
 * aus Umgebungsvariable, Manifest (Abschnitt `provisioning`) und neutralen
 * Vorgaben — in dieser Rangfolge. Auch rein lesende Ansichten (Einladungslink,
 * Kennzahlen) brauchen ihn, ohne dass ein Anbieter eingerichtet sein muss.
 */
export interface InstanceContract {
  baseDomain: string;
  /** Muster des Hostnamens; `{slug}` = Subdomain, `{base}` = Basisdomain. */
  subdomainPattern: string;
  /** Pfad der Gesundheitsprüfung (Pflicht-Endpunkt des Instanz-Vertrags). */
  healthPath: string;
  /** Namenspräfix der Anwendungen beim Anbieter: `<präfix>-<subdomain>`. */
  instancePrefix: string;
  /** Pfad des Einladungslinks (Token als Query, SETUP_TOKEN). */
  setupPath: string;
  /** Pfad der Einrichtungs-Auskunft; `null` = die Software bietet keine (optional). */
  setupStatusPath: string | null;
  /**
   * Pfad des Kennzahlen-Endpunkts (METRICS_TOKEN); `null` = die Software
   * bietet keine — der Kennzahlenabruf überspringt ihre Instanzen sauber.
   */
  metricsPath: string | null;
}

/** Ein Dateipfad (`/docker-compose.yml`, `./x.yaml`) statt einer Git-URL. */
function isPath(value: string | undefined): value is string {
  return (
    value !== undefined &&
    !value.includes('://') &&
    !value.includes('@') &&
    (value.startsWith('/') || value.startsWith('./') || /\.ya?ml$/i.test(value))
  );
}

/** Der Hostname einer Instanz nach dem Muster des Manifests. */
export function instanceHost(
  contract: Pick<InstanceContract, 'baseDomain' | 'subdomainPattern'>,
  slug: string,
): string {
  return contract.subdomainPattern
    .split('{slug}')
    .join(slug)
    .split('{base}')
    .join(contract.baseDomain);
}

/**
 * Der GETEILTE Postausgang aller Kundeninstanzen.
 *
 * Die Kunden-Compose verlangt `SMTP_HOST` mit `${SMTP_HOST:?…}`; fehlt er,
 * macht der Anbieter daraus die Fehlermeldung als Wert (gemessen am
 * 11.09.2026: ein deutscher Satz als `SMTP_HOST`). Deshalb wird ohne diese
 * Daten keine Instanz angelegt.
 */
export interface InstanceSmtp {
  host: string;
  port: string;
  user: string;
  pass: string;
  /**
   * PFLICHT, nicht nur der Host: Ohne ihn greift die Vorgabe der
   * Kunden-Compose (`noreply@example.com`), und der Postausgang bindet den
   * Absender an das Konto — er wiese ihn mit 553 ab.
   */
  from: string;
}

/** Neutrale Vorgaben des Vertrags. */
export const CONTRACT_PRESET: InstanceContract = {
  baseDomain: 'example.com',
  subdomainPattern: '{slug}.{base}',
  healthPath: '/api/health',
  instancePrefix: 'instance',
  setupPath: '/api/setup/start',
  setupStatusPath: '/api/setup/status',
  metricsPath: '/api/intern/kennzahlen',
};

/**
 * Trimmt und streift EIN Paar umschliessender Anführungszeichen ab. Manche
 * Anbieter schreiben ihre Werte gequotet in die Umgebung (`'"main"'`).
 *
 * Leer heisst `undefined` und nicht `''` — dann greift die Vorgabe.
 */
export function sanitize(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    if ((first === '"' || first === "'") && value[value.length - 1] === first) {
      value = value.slice(1, -1).trim();
    }
  }
  return value === '' ? undefined : value;
}

@Injectable()
export class InstanceContractService {
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly manifestService?: ManifestService,
  ) {}

  /**
   * Der Manifest-Abschnitt `provisioning` der App `appSlug` — ohne ManifestService
   * (Tests) leer. Ohne `appSlug` die Standard-App: nur dort zulässig, wo es
   * wirklich keinen App-Kontext gibt (Prüfläufe, Abgleich über alle Apps).
   * Eine unbekannte App fällt NICHT auf die Standard-App zurück, sondern auf
   * die neutralen Vorgaben — ein fremder Host wäre schlimmer als ein toter Pfad.
   */
  private manifestOf(appSlug?: string) {
    if (appSlug === undefined) return this.manifestService?.provisioning;
    return this.manifestService?.app(appSlug)?.provisioning ?? PROVISIONING_PRESET;
  }

  /** Der Instanz-Vertrag einer App: Umgebungsvariable, dann Manifest, dann Vorgabe. */
  contract(appSlug?: string): InstanceContract {
    const manifest = this.manifestOf(appSlug);
    const env = (name: string) => sanitize(this.config.get<string>(name));
    return {
      baseDomain:
        env('CONTROL_INSTANCE_BASE_DOMAIN') ??
        sanitize(manifest?.instanceDomainBase) ??
        CONTRACT_PRESET.baseDomain,
      subdomainPattern:
        sanitize(manifest?.subdomainPattern) ?? CONTRACT_PRESET.subdomainPattern,
      healthPath: sanitize(manifest?.healthPath) ?? CONTRACT_PRESET.healthPath,
      instancePrefix:
        env('CONTROL_INSTANCE_PREFIX') ??
        sanitize(manifest?.instancePrefix) ??
        CONTRACT_PRESET.instancePrefix,
      setupPath:
        env('CONTROL_INSTANCE_SETUP_PATH') ??
        sanitize(manifest?.setupPath) ??
        CONTRACT_PRESET.setupPath,
      // Ohne Manifest (Prüfläufe) gilt die Vorgabe des Vertrags. MIT Manifest
      // heisst „nicht angegeben": die Software bietet den optionalen Endpunkt
      // nicht, und seine Abfrage entfällt.
      setupStatusPath:
        env('CONTROL_INSTANCE_SETUP_STATUS_PATH') ??
        (manifest === undefined
          ? CONTRACT_PRESET.setupStatusPath
          : (sanitize(manifest.setupStatusPath ?? undefined) ?? null)),
      metricsPath:
        env('CONTROL_INSTANCE_METRICS_PATH') ??
        (manifest === undefined
          ? CONTRACT_PRESET.metricsPath
          : (sanitize(manifest.metricsPath ?? undefined) ?? null)),
    };
  }

  /**
   * Die Compose-Quelle der App: `repository`, sonst `composeSource` (Git-URL);
   * ein Pfad in `composeSource` ist der Pfad der Compose-Datei. KEIN Rückfall
   * auf die Standard-App und keine Umgebungsvariable: eine Instanz entsteht
   * immer aus der Quelle IHRER App. Ohne ManifestService (Prüfläufe ohne
   * Manifeste) gilt die leere Vorgabe.
   */
  source(appSlug: string): { repository: string; composePath: string } {
    if (this.manifestService === undefined) {
      return { repository: '', composePath: PROVISIONING_PRESET.composePath };
    }
    const manifest = this.manifestService.app(appSlug)?.provisioning;
    if (manifest === undefined) {
      throw new Error(`Die App "${appSlug}" hat kein Manifest — ihre Instanz lässt sich nicht anlegen.`);
    }
    const composeSource = sanitize(manifest.composeSource);
    const repository =
      sanitize(manifest.repository) ?? (isPath(composeSource) ? undefined : composeSource);
    if (repository === undefined) {
      throw new Error(
        `Im Manifest der App "${appSlug}" fehlt provisioning.repository (oder eine Git-URL in composeSource).`,
      );
    }
    return {
      repository,
      composePath:
        (isPath(composeSource) ? composeSource : undefined) ??
        sanitize(manifest.composePath) ??
        PROVISIONING_PRESET.composePath,
    };
  }

  /**
   * Woher die Release-Tags der App kommen: `repository`, sonst `composeSource` — aber nur eine https-Adresse
   * (öffentliches Repository, kein Schlüssel). `null` = keine Quelle; dann gibt es keine Versionsprüfung.
   */
  releaseSource(appSlug: string): { repository: string; tagPattern: string } | null {
    const manifest = this.manifestService?.app(appSlug)?.provisioning;
    if (manifest === undefined) return null;
    const repository = [manifest.repository, manifest.composeSource]
      .map((value) => sanitize(value))
      .find((value) => value !== undefined && isHttpsRepository(value));
    return repository === undefined ? null : { repository, tagPattern: manifest.updates?.tagPattern ?? UPDATES_PRESET.tagPattern };
  }

  /** Alle Namenspräfixe der Apps (ohne Manifest: das der Vorgabe), länger zuerst. */
  instancePrefixes(): string[] {
    const slugs = (this.manifestService?.apps ?? []).map((a) => a.product.slug);
    const all = slugs.length === 0 ? [this.contract()] : slugs.map((slug) => this.contract(slug));
    return [...new Set(all.map((c) => c.instancePrefix))].sort((a, b) => b.length - a.length);
  }

  /** Pfad des Organisations-Endpunkts, wenn die App den Instanz-Vertrag 2 erklärt; sonst `null` (kein Abgleich). */
  organisationPath(appSlug: string): string | null {
    const manifest = this.manifestOf(appSlug);
    return manifest !== undefined && manifest.contract === 2 ? manifest.organisationPath : null;
  }

  /** Adresse, an die eine Instanz ihre signierte Änderungsmeldung schickt. */
  noticeUrl(instanceId: string): string {
    return `${baseUrl(this.config)}/api/organisation/notice/${instanceId}`;
  }

  /** Fordert das App-Manifest die Registrierungsdaten (`SETUP_EMAIL`, `SETUP_NAME`) an? Ohne Manifest: nein. */
  passesRegistrationData(appSlug?: string): boolean {
    return this.manifestOf(appSlug)?.passRegistrationData ?? false;
  }

  /** Die Umgebungsvorlagen je Instanz aus dem Manifest (leer ohne Manifest). */
  instanceEnvTemplates(appSlug?: string): Readonly<Record<string, string>> {
    return this.manifestOf(appSlug)?.instanceEnv ?? {};
  }

  /**
   * ANWENDUNGEN DES EIGENEN BETRIEBS, die der Abgleich nicht als verwaist
   * melden soll (Verwaltung, Webseite, Demo). Sie heissen nach demselben
   * Schema wie eine Kundeninstanz und stünden sonst dauerhaft unter „Heute" —
   * eine Liste, die immer dasteht, liest niemand mehr.
   *
   * Sie können keine Kundeninstanz verdecken: `InstanceService.isTaken`
   * prüft eine Subdomain gegen `<präfix>-<subdomain>` beim Anbieter, diese
   * Namen sind damit strukturell vergeben.
   *
   * EINE GESETZTE, ABER LEERE VARIABLE HEISST „NICHTS AUSSCHLIESSEN"
   * (`!== undefined`, nicht `||`).
   */
  ownApplications(): readonly string[] {
    const raw = this.config.get<string>('CONTROL_COOLIFY_OWN_APPLICATIONS');
    if (raw === undefined) return this.manifestService?.admin.provisioning.ownApplications ?? [];
    return raw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '');
  }

  /**
   * `CONTROL_INSTANCE_SMTP_*` — im EIGENEN Namensraum, nicht `SMTP_*`: das sind
   * die Versanddaten DIESER Verwaltung, zwei Rollen. `null`, sobald Host ODER
   * Absender fehlt — dann wird keine Instanz angelegt. Eine stumme Instanz
   * ist schlechter als keine.
   */
  instanceSmtp(): InstanceSmtp | null {
    const read = (name: string) =>
      sanitize(this.config.get<string>(`CONTROL_INSTANCE_SMTP_${name}`));
    const host = read('HOST');
    const from = read('FROM');
    if (host === undefined || from === undefined) return null;
    return {
      host,
      port: read('PORT') ?? '587',
      user: read('USER') ?? '',
      pass: read('PASS') ?? '',
      from,
    };
  }
}

@Global()
@Module({ providers: [InstanceContractService], exports: [InstanceContractService] })
export class InstanceContractModule {}
