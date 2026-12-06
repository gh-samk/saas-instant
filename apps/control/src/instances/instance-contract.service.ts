import { Global, Injectable, Module, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ManifestService } from '../manifest/manifest.service';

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

  /** Der Manifest-Abschnitt `provisioning` — ohne ManifestService (Tests) leer. */
  private get manifest() {
    return this.manifestService?.provisioning;
  }

  /** Der Instanz-Vertrag: Umgebungsvariable, dann Manifest, dann Vorgabe. */
  contract(): InstanceContract {
    const env = (name: string) => sanitize(this.config.get<string>(name));
    return {
      baseDomain:
        env('CONTROL_INSTANCE_BASE_DOMAIN') ??
        sanitize(this.manifest?.instanceDomainBase) ??
        CONTRACT_PRESET.baseDomain,
      subdomainPattern:
        sanitize(this.manifest?.subdomainPattern) ?? CONTRACT_PRESET.subdomainPattern,
      healthPath: sanitize(this.manifest?.healthPath) ?? CONTRACT_PRESET.healthPath,
      instancePrefix:
        env('CONTROL_INSTANCE_PREFIX') ??
        sanitize(this.manifest?.instancePrefix) ??
        CONTRACT_PRESET.instancePrefix,
      setupPath:
        env('CONTROL_INSTANCE_SETUP_PATH') ??
        sanitize(this.manifest?.setupPath) ??
        CONTRACT_PRESET.setupPath,
      // Ohne Manifest (Prüfläufe) gilt die Vorgabe des Vertrags. MIT Manifest
      // heisst „nicht angegeben": die Software bietet den optionalen Endpunkt
      // nicht, und seine Abfrage entfällt.
      setupStatusPath:
        env('CONTROL_INSTANCE_SETUP_STATUS_PATH') ??
        (this.manifest === undefined
          ? CONTRACT_PRESET.setupStatusPath
          : (sanitize(this.manifest.setupStatusPath ?? undefined) ?? null)),
      metricsPath:
        env('CONTROL_INSTANCE_METRICS_PATH') ??
        (this.manifest === undefined
          ? CONTRACT_PRESET.metricsPath
          : (sanitize(this.manifest.metricsPath ?? undefined) ?? null)),
    };
  }

  /** Die Umgebungsvorlagen je Instanz aus dem Manifest (leer ohne Manifest). */
  instanceEnvTemplates(): Readonly<Record<string, string>> {
    return this.manifest?.instanceEnv ?? {};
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
