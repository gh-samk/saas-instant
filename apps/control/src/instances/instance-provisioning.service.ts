import { randomBytes } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  datePlusDays,
  dateStringFromDate,
  deletionDay,
  today,
  toDate,
} from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { dayReadable } from '../common/calendar';
import { InstanceContractService, instanceHost } from './instance-contract.service';
import { CryptoService } from '../crypto/crypto.service';
import { ProvisioningFailedError, WAIT, realWait, type Wait } from '../provisioning/provisioner';
import { ProvisionerRegistry } from '../provisioning/provisioner-registry';
import { buildInstanceEnvironment } from './instance-environment';
import { writeSystemNote } from '../notes/system-note';
import { PrismaService } from '../prisma/prisma.service';
import { HEALTH_TIMEOUT_S, BACKUP_MISSING_AFTER_DAYS } from './instance.rules';
import { InvitationSendService } from './invitation-send.service';
import { OrganisationSyncService } from '../organisation/organisation-sync.service';

export { WAIT, realWait };
export type { Wait };

/** Wie oft der Health-Check versucht wird (Millisekunden). */
export const HEALTH_INTERVAL_MS = 5_000;
/**
 * Präfix der Meldung, wenn das Deployment durch ist, die Instanz aber noch
 * nicht antwortet — KEIN Fehlschlag.
 *
 * Meist fehlt nur das TLS-Zertifikat. Hier stand bis zum 11.09.2026 ein
 * Fehlschlag, und das war eine Sackgasse: Die Instanz lief, blieb aber für
 * immer auf `wird_erstellt`, weil nur der Aufbau selbst sie auf `aktiv` setzt.
 * Verwerfen ging nicht, weil in Coolify eine Anwendung stand. Das
 * Provisionierungsskript behandelte denselben Fall immer nur als Warnung.
 *
 * Die Karte erkennt den Zustand an diesem Präfix und bietet „Erneut prüfen"
 * an — ein reiner Lesezugriff auf die Instanz, kein Schreibvorgang gegen
 * Coolify (R1).
 */
export const REACHABILITY_PENDING = 'Erreichbarkeit ausstehend: ';

/**
 * Ein einzelner Health-Check gegen die frische Instanz.
 *
 * Auswechselbar, damit Prüfläufe nicht ins Netz greifen — sonst hinge der
 * Aufbau in jedem Test die volle Zeitgrenze lang an einem Hostnamen, den es
 * nicht gibt.
 */
export type HealthCheck = (fqdn: string, path?: string) => Promise<boolean>;

/** Injektionsmarke der Gesundheitsprüfung. */
export const HEALTH_CHECK = 'HEALTH_CHECK';

export const realHealthCheck: HealthCheck = async (fqdn, path = '/api/health') => {
  const abort = new AbortController();
  const clock = setTimeout(() => abort.abort(), 5_000);
  try {
    const response = await fetch(`https://${fqdn}${path}`, {
      signal: abort.signal,
      redirect: 'error',
    });
    return response.ok;
  } catch {
    // Noch nicht da — TLS und Start brauchen einen Moment.
    return false;
  } finally {
    clearTimeout(clock);
  }
};

/**
 * DER LANG LAUFENDE TEIL — ausserhalb der HTTP-Anfrage.
 *
 * Warum getrennt: Coolify braucht laut Provisionierungsskript Minuten, nicht
 * Sekunden. Eine Anfrage, die so lange offen bliebe, beantwortete „was, wenn
 * ich die Seite verlasse" gar nicht erst. Stattdessen führt dieser Dienst den
 * Vorgang im Hintergrund und schreibt jeden Zwischenstand nach
 * `Instanz.meldung` — die Oberfläche holt sich den serverseitigen Stand und
 * braucht keinen eigenen Speicher.
 *
 * KEIN STILLER HALBZUSTAND (E3-12): Jeder Abbruch landet als Klartext in
 * `meldung` und als Zeile im Audit-Log. Es gibt bewusst KEINEN automatischen
 * zweiten Versuch — das wäre eine dritte Schreiboperation gegen Coolify, die
 * R1 nicht kennt, und sie liefe ohne Bestätigung eines Menschen.
 */
@Injectable()
export class InstanceProvisioningService {
  private readonly logger = new Logger(InstanceProvisioningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly instanceContract: InstanceContractService,
    private readonly provisioners: ProvisionerRegistry,
    // Beide über eine Marke, nicht über einen Vorgabewert — siehe `Warten`.
    // Die Reihenfolge bleibt, damit Prüfläufe den Dienst weiterhin mit `new`
    // bauen können; injiziert wird er im Betrieb über `InstanceModule`.
    @Inject(WAIT) private readonly wait: Wait,
    @Inject(HEALTH_CHECK)
    private readonly checkHealth: HealthCheck,
    private readonly crypto: CryptoService,
    /** Schickt die Einladung einer selbst registrierten Instanz, sobald sie aktiv ist; ohne ihn (Prüfläufe) entfällt das. */
    @Optional() private readonly invitation?: InvitationSendService,
    /** Gibt der neuen Instanz den Organisationsdatensatz, bevor die Einrichtungsmail hinausgeht (nur Apps mit Vertrag 2). */
    @Optional() private readonly organisation?: OrganisationSyncService,
  ) {}

  private hostFor(subdomain: string, appSlug?: string): string {
    return instanceHost(this.instanceContract.contract(appSlug), subdomain);
  }

  private applicationName(subdomain: string, appSlug?: string): string {
    return `${this.instanceContract.contract(appSlug).instancePrefix}-${subdomain}`;
  }

  /**
   * Legt die Instanz über den Provisioner an und wartet auf den Health-Check.
   * Danach steht die Instanz auf `aktiv`.
   *
   * Was der Anbieter dabei im Einzelnen tut (anlegen, Umgebung, Domäne,
   * ausrollen), weiss nur er; diese Methode kennt `create` und die
   * Rückmeldungen `onCreated` / `onProgress`.
   */
  async executeFrom(
    instanceId: string,
    subdomain: string,
    secrets: { metricsToken: string; setupToken: string },
    provider: string,
    /** App der Instanz: bestimmt Vertrag UND Compose-Quelle. Ohne sie scheitert der Aufbau. */
    appSlug?: string,
    /** Angaben der Registrierung; gehen nur an die Instanz, wenn das App-Manifest sie anfordert. */
    registration?: { email: string | null; name: string | null },
    /** Release-Tag, auf dem die Anwendung entsteht; fehlt er, gilt der Standard-Branch. */
    version?: string | null,
  ): Promise<void> {
    if (appSlug === undefined) {
      await this.fail(instanceId, 'Der Aufbau kennt die App der Instanz nicht.');
      return;
    }
    const host = this.hostFor(subdomain, appSlug);
    try {
      // GENAU EINMAL erzeugt. Ein zweiter Aufruf lieferte andere Zufallswerte —
      // dann stünde in der Anwendung ein anderes Datenbankpasswort als in den
      // Umgebungsvariablen, und die Instanz käme nie hoch.
      // Die Anbindung (Vertrag 2) bekommt eine neue Instanz nur nach bestandener „Vertrag prüfen"-Probe; sonst setzt der Updater
      // die Variablen nach, sobald die Probe besteht und die Instanz das nächste Mal aktualisiert wird.
      const organisationReady =
        this.instanceContract.organisationPath(appSlug) !== null &&
        (await this.prisma.app.findUnique({ where: { slug: appSlug }, select: { contractCheckPassed: true } }))?.contractCheckPassed === true;
      const environment = buildInstanceEnvironment({
        host,
        subdomain,
        smtp: this.instanceContract.instanceSmtp(),
        secrets,
        templates: this.instanceContract.instanceEnvTemplates(appSlug),
        registration:
          this.instanceContract.passesRegistrationData(appSlug) && registration?.email
            ? { email: registration.email, name: registration.name }
            : undefined,
        organisation:
          !organisationReady
            ? undefined
            : {
                token: randomBytes(32).toString('hex'),
                signingKey: randomBytes(32).toString('hex'),
                noticeUrl: this.instanceContract.noticeUrl(instanceId),
              },
      });
      // Die Umgebung (alle Geheimnisse der Instanz) liegt ab hier verschlüsselt
      // in der Verwaltung — VOR dem Anlegen, damit sie auch bei einem
      // Abbruch des Anbieters nicht verloren ist.
      await this.prisma.instance.update({
        where: { id: instanceId },
        data: { environmentEncrypted: this.crypto.encrypt(JSON.stringify(environment)) },
      });

      await this.provisioners.get(provider).create(
        {
          name: this.applicationName(subdomain, appSlug),
          host,
          environment,
          source: this.instanceContract.source(appSlug),
          version,
        },
        {
          onProgress: (text) => this.report(instanceId, text),
          onCreated: async (ref) => {
            await this.prisma.instance.update({
              where: { id: instanceId },
              data: { providerRef: ref },
            });
          },
        },
      );

      await this.report(instanceId, 'Warte auf Health-Check …');
      const healthy = await this.waitOnHealth(host, appSlug);
      if (!healthy) {
        await this.fail(
          instanceId,
          `${REACHABILITY_PENDING}Das Deployment ist durchgelaufen, ` +
            `aber https://${host}${this.instanceContract.contract(appSlug).healthPath} antwortet noch nicht. Meist ` +
            'fehlt nur das TLS-Zertifikat — „Erneut prüfen" fragt noch einmal.',
        );
        return;
      }

      await this.reportReady(instanceId, subdomain, host, {
        name: 'instanz-aufbau',
        userId: null,
      });
    } catch (exception) {
      if (exception instanceof ProvisioningFailedError) {
        // Der Anbieter hat den fertigen Klartext geliefert.
        await this.fail(instanceId, exception.message);
        return;
      }
      const reason = exception instanceof Error ? exception.message : String(exception);
      await this.fail(
        instanceId,
        `Fehlgeschlagen: ${reason}. Es wurde nichts gelöscht; bitte beim Anbieter ` +
          'nachsehen.',
      );
    }
  }

  /**
   * Setzt die Instanz auf `aktiv` — nach dem Aufbau ODER nach „Erneut prüfen".
   *
   * EINE Stelle für beide Wege, damit die Bedingung (nur aus `wird_erstellt`)
   * und der Nachweis nicht auseinanderlaufen.
   */
  private async reportReady(
    instanceId: string,
    subdomain: string,
    fqdn: string,
    actor: { name: string; userId: string | null },
  ): Promise<void> {
    // =================================================================
    // NUR FERTIGMELDEN, WENN DIE INSTANZ NOCH IM AUFBAU IST
    // =================================================================
    //
    // DER FEHLER, DER DAS AUSGELÖST HAT: Hier stand ein bedingungsloses
    // `update`. Wer eine gerade entstehende Instanz archivierte — zwei
    // Klicks, während dieser Lauf noch arbeitete —, bekam sie danach
    // wieder als `aktiv` zurück: Der Aufbau überschrieb den Zustand, den
    // er nicht gesetzt hatte. In Coolify war der Container gestoppt, im
    // CRM stand „aktiv". Ein stiller Widerspruch zwischen Anzeige und
    // Wirklichkeit.
    //
    // Aufgefallen ist es dem Integrationstest „stoppt bei zwei
    // GLEICHZEITIGEN Archivierungen nur einmal in Coolify", der etwa jeden
    // zehnten Lauf rot wurde. Die erste Vermutung — ein Rennen zwischen
    // den beiden Archivierungen — war falsch; der bedingte Schreibvorgang
    // dort hat immer gehalten. Der dritte Schreiber war dieser hier.
    //
    // `updateMany` mit Bedingung statt `update`: Trifft es keine Zeile,
    // hat jemand anderes den Zustand inzwischen bestimmt, und das ist in
    // Ordnung — der Aufbau ist trotzdem durchgelaufen und hat seine
    // Audit-Zeile verdient.
    const adopted = await this.prisma.instance.updateMany({
      where: { id: instanceId, status: 'provisioning' },
      data: { status: 'active', message: null },
    });
    if (adopted.count === 0) {
      this.logger.warn(
        `Instanz ${instanceId}: Aufbau fertig, aber der Zustand wurde ` +
          'zwischenzeitlich von anderer Stelle gesetzt (etwa durch eine ' +
          'Archivierung). Der Aufbau meldet NICHT „aktiv" — sonst machte ' +
          'er die Archivierung stillschweigend rückgängig.',
      );
    }
    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceReady,
      objectType: 'Instance',
      objectId: instanceId,
      afterValue: { subdomain, status: 'active' },
    });
    this.logger.log(`Instanz ${fqdn} ist bereit.`);
    // Nur der Lauf, der `provisioning` → `active` wirklich gesetzt hat, verschickt: so geht es auch dann genau einmal hinaus,
    // wenn Aufbau und „Erneut prüfen" zugleich fertigmelden.
    if (adopted.count === 1) {
      // Erst der Datensatz, dann die Einladung: Die Einrichtung soll bekannte Angaben nicht noch einmal erfragen. Scheitert
      // die Übergabe, bleibt sie zur Wiederholung vorgemerkt und die Einladung geht trotzdem hinaus (sie ließe sich sonst
      // von einer nicht erreichbaren Instanz beliebig lange aufhalten).
      await this.deliverOrganisation(instanceId);
      await this.inviteWhenActive(instanceId);
    }
  }

  private async deliverOrganisation(instanceId: string): Promise<void> {
    if (this.organisation === undefined) return;
    try {
      await this.organisation.deliverInitial(instanceId);
    } catch (error) {
      this.logger.error(
        `Organisationsdaten für Instanz ${instanceId} konnten nicht übergeben werden: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Jede Instanz bekommt ihre Einladung automatisch, sobald sie aktiv ist: Wer sie bekommt, hat keinen Zugang zum Server.
   * Bei Selbstregistrierung (`Subscription.registrationKind`) nur nach bestätigter Adresse (Double-Opt-in); im Admin
   * angelegte Instanzen gehen an die hinterlegte Ansprechperson. Ohne Adresse geht nichts hinaus (steht im Log). Ein Fehler
   * hier darf den Aufbau nicht zurückdrehen; er steht im Log (und die Einladung lässt sich von Hand schicken).
   */
  private async inviteWhenActive(instanceId: string): Promise<void> {
    if (this.invitation === undefined) return;
    try {
      const instance = await this.prisma.instance.findUnique({
        where: { id: instanceId },
        select: { subscriptionId: true, subscription: { select: { registrationKind: true, confirmedAt: true } } },
      });
      if (instance === null) return;
      // Selbstregistrierung: ohne Bestätigung (Double-Opt-in) geht keine Einladung an eine fremde Adresse.
      if (instance.subscription.registrationKind !== null && instance.subscription.confirmedAt === null) return;
      const result = await this.invitation.send(
        instance.subscriptionId,
        { name: instance.subscription.registrationKind === null ? 'instanz-aufbau' : 'registration', userId: null },
        { ip: null, userAgent: null },
      );
      if (!result.sent) {
        this.logger.error(`Einladung zu Instanz ${instanceId} ging nicht hinaus (${result.reason ?? 'unbekannt'}).`);
      }
    } catch (error) {
      this.logger.error(
        `Einladung zu Instanz ${instanceId} ging nicht hinaus: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * „Erneut prüfen": fragt EINMAL, ob die Instanz jetzt antwortet, und setzt
   * sie dann auf `aktiv`.
   *
   * NUR LESEND gegen die Instanz und GAR NICHT gegen Coolify — deshalb keine
   * dritte Schreiboperation (R1) und kein Widerspruch zu „kein Erneut
   * versuchen": Jene Regel gilt dem Wiederholen von Schreibvorgängen. Ob der
   * Zustand diese Prüfung überhaupt erlaubt, entscheidet `InstanceService`.
   */
  async checkReachability(
    instanceId: string,
    subdomain: string,
    actor: { name: string; userId: string | null },
    appSlug?: string,
  ): Promise<boolean> {
    const fqdn = this.hostFor(subdomain, appSlug);
    if (!(await this.checkHealth(fqdn, this.instanceContract.contract(appSlug).healthPath))) return false;
    await this.reportReady(instanceId, subdomain, fqdn, actor);
    return true;
  }

  /**
   * Stoppt die Anwendung, löst eine letzte Sicherung aus und setzt den Status.
   *
   * NIEMALS LÖSCHEN. Scheitert das Stoppen, bleibt die Instanz auf `gestoppt`
   * stehen und die `meldung` nennt den Grund — auch das ist ein sichtbarer
   * Zustand und kein Halbzustand.
   */
  async executeArchivingFrom(instanceId: string): Promise<void> {
    const instance = await this.prisma.instance.findUnique({
      where: { id: instanceId },
      select: {
        id: true,
        subscription: { select: { companyId: true } },
        subdomain: true,
        provider: true,
        providerRef: true,
        backups: { orderBy: { date: 'desc' }, take: 1, select: { date: true } },
      },
    });
    if (instance === null) return;

    const hints: string[] = [];
    try {
      if (instance.providerRef === null) {
        hints.push(
          'Beim Anbieter ist zu dieser Instanz keine Anwendung hinterlegt — es ' +
            'wurde nichts gestoppt. Bitte von Hand prüfen.',
        );
      } else {
        await this.report(instanceId, 'Die Instanz wird gestoppt …');
        await this.provisioners.get(instance.provider).stop(instance.providerRef);
      }

      // DER SICHERUNGSSTAND WIRD GENANNT, NICHT BEHAUPTET ([W2]).
      //
      // Eine frühere Fassung rief hier `loeseSicherungAus` gegen einen
      // Coolify-Endpunkt, den es in dieser Betriebsform nicht gibt: Die
      // Datenbank einer Instanz liegt in deren Compose-Stapel und ist keine
      // eigene Coolify-Ressource, die zugehörige UUID wurde nie befüllt. Der
      // Aufruf war toter Code und zugleich der einzige erfundene Beleg in der
      // ganzen Anbindung.
      //
      // Stattdessen steht hier, WIE ES WIRKLICH IST — und wenn die letzte
      // Sicherung zu alt ist, steht das als Handlungsaufforderung im Verlauf.
      // Eine archivierte Instanz meldet sich nicht mehr über die
      // Dashboard-Aufgabe, deshalb muss es an dieser Stelle stehen.
      hints.push(this.backupState(instance.backups[0]?.date ?? null));

      const hint = hints.join(' ');
      // DIESELBE BEDINGUNG WIE BEIM AUFBAU, aus demselben Grund: Dieser Lauf
      // hat die Instanz auf `gestoppt` vorgefunden und schreibt nur dann
      // weiter, wenn sie es noch ist. Ein bedingungsloses `update` machte
      // sonst aus jedem zwischenzeitlichen Zustand ein „archiviert".
      await this.prisma.instance.updateMany({
        where: { id: instanceId, status: 'stopped' },
        data: {
          status: 'archived',
          archivedAt: toDate(today()),
          message: hint,
        },
      });
      await this.audit.log({
        userId: null,
        actor: 'instanz-aufbau',
        action: AUDIT_ACTION.instanceArchived,
        objectType: 'Instance',
        objectId: instanceId,
        afterValue: {
          subdomain: instance.subdomain,
          status: 'archived',
          hint,
        },
      });

      // DER VERLAUF IST DIE STELLE, AN DER JEMAND WOCHEN SPÄTER NACHSIEHT.
      //
      // Die Instanz-Karte zeigt im archivierten Zustand nur noch die
      // Stammdaten; ein Hinweis, der ausschliesslich in `meldung` stünde, wäre
      // dort unsichtbar — genau der stille Halbzustand, den E3-12
      // ausschliesst. Die Systemnotiz steht dauerhaft im Verlauf der
      // Organisation und ist unveränderlich.
      await writeSystemNote(
        this.prisma,
        instance.subscription.companyId,
        [
          `Instanz ${instance.subdomain} archiviert: gestoppt, Status auf ` +
            '„Archiviert" gesetzt. Es wurde nichts gelöscht — die Daten ' +
            `bleiben bis zur automatischen Löschung am ${dayReadable(deletionDay(today()))} ` +
            'erhalten (Rechnungen auch danach). Wiederherstellung als neue Instanz im Bereich „Sicherungen".',
          hint,
        ]
          .filter((part): part is string => part !== null && part.length > 0)
          .join(' '),
      );
    } catch (exception) {
      const reason = exception instanceof Error ? exception.message : String(exception);
      await this.fail(
        instanceId,
        `Fehlgeschlagen: ${reason}. Es wurde nichts gelöscht; die Instanz ` +
          'steht weiterhin beim Anbieter.',
      );
    }
  }

  /**
   * Sagt, wie es um die letzte Sicherung steht — als Klartext für den Verlauf.
   *
   * Die Archivierung LÖST KEINE Sicherung aus (siehe oben). Sie sagt, was da
   * ist, und benennt den Handgriff, wenn es nicht reicht. Das ist die ehrliche
   * Fassung von „letzten Dump ziehen": Was dieses System nicht selbst tun
   * kann, behauptet es auch nicht.
   */
  private backupState(last: Date | null): string {
    if (last === null) {
      return (
        'ACHTUNG: Für diese Instanz ist nie eine Sicherung gemeldet worden. ' +
        'Bitte VOR dem Aufräumen beim Anbieter eine Sicherung ziehen und extern ' +
        'ablegen — die Daten bleiben bis dahin im gestoppten Container.'
      );
    }
    const day = dateStringFromDate(last);
    if (day >= datePlusDays(today(), -BACKUP_MISSING_AFTER_DAYS)) {
      return `Letzte Sicherung: ${day}.`;
    }
    return (
      `ACHTUNG: Die letzte Sicherung stammt vom ${day} und ist damit nicht ` +
      'mehr aktuell. Bitte beim Anbieter eine abschliessende Sicherung ziehen — ' +
      'die Daten bleiben bis dahin im gestoppten Container.'
    );
  }

  /** Fragt den Health-Endpunkt der frischen Instanz, bis er antwortet. */
  private async waitOnHealth(fqdn: string, appSlug?: string): Promise<boolean> {
    // FESTE VERSUCHSZAHL statt Uhrzeit. Gegen `Date.now()` gerechnet drehte
    // die Schleife in Tests mit ausgeschalteter Wartefunktion 180 Sekunden
    // leer; so ist sie dort sofort durch. Im Betrieb dauert es gleich lang
    // oder etwas länger (jeder Versuch hat eigene 5 s Zeitgrenze) — für ein
    // Zertifikat, das noch unterwegs ist, eher ein Vorteil.
    const attempts = Math.ceil((HEALTH_TIMEOUT_S * 1000) / HEALTH_INTERVAL_MS);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await this.checkHealth(fqdn, this.instanceContract.contract(appSlug).healthPath)) return true;
      await this.wait(HEALTH_INTERVAL_MS);
    }
    return false;
  }

  private async report(instanceId: string, text: string): Promise<void> {
    await this.prisma.instance.update({
      where: { id: instanceId },
      data: { message: text },
    });
  }

  /**
   * Hält das Scheitern fest — sichtbar in der Karte und im Nachweis.
   *
   * Der Status bleibt bewusst, wie er ist (`wird_erstellt` bzw. `gestoppt`):
   * Ein eigener `fehlgeschlagen`-Enumwert wäre eine Schemaänderung, die der
   * Datenvertrag der Oberfläche nicht kennt (Offener Punkt 12.1). Die Meldung
   * trägt die Aussage vollständig, und die Karte zeigt sie in beiden
   * Zuständen an.
   */
  private async fail(instanceId: string, text: string): Promise<void> {
    this.logger.error(`Instanz ${instanceId}: ${text}`);
    await this.prisma.instance.update({
      where: { id: instanceId },
      data: { message: text },
    });
    await this.audit.log({
      userId: null,
      actor: 'instanz-aufbau',
      action: AUDIT_ACTION.instanceProvisioningError,
      objectType: 'Instance',
      objectId: instanceId,
      afterValue: { message: text },
    });
  }
}
