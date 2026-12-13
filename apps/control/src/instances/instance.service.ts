import { Injectable, Logger, Optional } from '@nestjs/common';
import { ManifestService } from '../manifest/manifest.service';
import { randomBytes } from 'crypto';
import { datePlusDays, dateStringFromDate, today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { InstanceContractService, instanceHost } from './instance-contract.service';
import {
  normalizeSubdomain,
  subdomainError,
  subdomainSuggestion,
} from './subdomain';
import { ProvisionerRegistry } from '../provisioning/provisioner-registry';
import { CryptoService } from '../crypto/crypto.service';
import { CompanyNotFoundError } from '../companies/company.errors';
import type { DbClient } from '../prisma/db-client';
import { AwaitingApprovalError, SubscriptionNotFoundError } from '../subscriptions/subscription.errors';
import { writeSystemNote } from '../notes/system-note';
import { PrismaService } from '../prisma/prisma.service';
import { REACHABILITY_PENDING, InstanceProvisioningService } from './instance-provisioning.service';
import { invitationLinkFrom, toInstanceDetail, toMetrics } from './instance.response';
import {
  InstanceBusyError,
  InstanceExistsAlreadyError,
  InstanceNotFoundError,
  InstanceStatusMismatchError,
  InstanceSendMissingError,
  ReachabilityNotCheckableError,
  SubdomainInvalidError,
  SubdomainTakenError,
  DiscardNotPossibleError,
} from './instance.errors';
import { ReleaseSourceError, UnknownVersionError } from '../updates/instance-update.errors';
import { ReleaseCheckService } from '../updates/release-check.service';
import { updateAvailable } from '../updates/release-source';
import { consumePreview } from './instance.preview';
import type { InstanceListenEntry } from './instance.types';
import {
  DATABASE_NAME,
  ENVIRONMENT_VARIABLES,
  PREVIEW_VALID_MINUTES,
  BACKUP_MISSING_AFTER_DAYS,
  ADOPT_STALE_MS,
  UPDATE_STALE_MS,
  isBusy,
} from './instance.rules';
import type { InstanceDetail, InstancePreviewResponse,
  InstanceStatus,
} from './instance.types';

/** Wer die Handlung ausgelöst hat. */
export interface Actor {
  userId: string | null;
  name: string;
}

/**
 * Die Instanzverwaltung des CRM.
 *
 * HARTE REGEL R1, die alles hier bestimmt: Es gibt KEINE SQL-Verbindung zu
 * Kundendatenbanken. Auf einer Kundeninstanz existieren genau ZWEI
 * Schreibvorgänge — anlegen und stoppen/archivieren —, beide über die
 * Coolify-API und beide nur nach ausdrücklicher Bestätigung. Kein Löschen,
 * kein Wiederherstellen, kein „erneut versuchen" als dritte Schreiboperation.
 *
 * DREI MASSNAHMEN GEGEN DIE FALSCH GETIPPTE SUBDOMAIN, alle serverseitig:
 * 1. Der Vorschlag kommt aus dem Organisationsnamen (`subdomainSuggestion`).
 * 2. Die Verfügbarkeit wird gegen CRM UND Coolify geprüft, bevor irgendetwas
 *    passiert — und beim Anlegen noch einmal, weil dazwischen Zeit vergeht.
 * 3. Die Vorschau ist PFLICHT und liegt als Zeile in der Datenbank. Ein
 *    direkter Aufruf des Anlege-Endpunkts ohne sie wird abgewiesen.
 */
@Injectable()
export class InstanceService {
  private readonly logger = new Logger(InstanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly instanceContract: InstanceContractService,
    private readonly provisioning: InstanceProvisioningService,
    private readonly provisioners: ProvisionerRegistry,
    @Optional() private readonly manifest: ManifestService | undefined,
    private readonly releases: ReleaseCheckService,
  ) {}

  private hostFor(subdomain: string, appSlug?: string): string {
    return instanceHost(this.instanceContract.contract(appSlug), subdomain);
  }

  private applicationName(subdomain: string, appSlug?: string): string {
    return `${this.instanceContract.contract(appSlug).instancePrefix}-${subdomain}`;
  }

  /** Die Instanz eines Abos — oder `null`, wenn es keine gibt. */
  async get(subscriptionId: string): Promise<InstanceDetail | null> {
    const instance = await this.prisma.instance.findUnique({
      where: { subscriptionId },
      include: {
        metrics: { orderBy: { date: 'desc' }, take: 60 },
        backups: { orderBy: { date: 'desc' }, take: 1 },
        subscription: { select: { app: { select: { slug: true, latestVersion: true } } } },
      },
    });
    if (instance === null) return null;
    return toInstanceDetail(
      instance,
      instance.metrics,
      instance.backups,
      this.instanceContract.contract(instance.subscription.app.slug).baseDomain,
      instance.setupTokenEncrypted !== null,
      undefined,
      this.manifest?.app(instance.subscription.app.slug)?.app.metrics,
      instance.subscription.app.latestVersion,
    );
  }

  /**
   * Der Einrichtungslink im Klartext — der einzige Weg an das Geheimnis.
   *
   * [A.7] Vorher stand der fertige Link in der Antwort von `GET :id/instanz`,
   * also hinter blosser Sitzung, ohne zweiten Faktor, ohne Drosselung und ohne
   * Nachweis. Ein erbeutetes Sitzungs-Cookie hätte genügt, um bei jeder noch
   * nicht eingerichteten Kundeninstanz Administrator zu werden. Dieselbe
   * Schutzstufe wie bei den Zahlungsdaten ist hier das Mindeste.
   *
   * DER ZUGRIFF SELBST STEHT IM NACHWEIS — auch der erfolglose, denn dass
   * jemand es versucht hat, ist die eigentliche Auskunft.
   */
  async invitationLink(
    subscriptionId: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<{ invitationLink: string | null }> {
    // Erst die Organisation: Für eine fremde oder ausgedachte ID gibt es ein
    // 404 wie bei den Zahlungsdaten — und KEINEN Audit-Eintrag, sonst liesse
    // sich das Nachweisprotokoll mit 5 Anfragen je Minute füllen.
    const subscription = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: { id: true },
    });
    if (!subscription) throw new SubscriptionNotFoundError();

    const instance = await this.prisma.instance.findUnique({
      where: { subscriptionId },
      include: {
        metrics: { orderBy: { date: 'desc' }, take: 60 },
        subscription: { select: { app: { select: { slug: true } } } },
      },
    });

    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceInvitationLinkRead,
      objectType: 'Instance',
      objectId: instance?.id ?? null,
      // KEIN Geheimnis und kein Link im Nachweis — nur, dass gelesen wurde.
      afterValue: { subdomain: instance?.subdomain ?? null },
      ...source,
    });

    if (instance === null) return { invitationLink: null };
    const contract = this.instanceContract.contract(instance.subscription.app.slug);

    const status = instance.status as InstanceStatus;
    const values =
      status === 'active' ? toMetrics(instance.metrics, today()) : null;
    return {
      invitationLink: invitationLinkFrom(
        status,
        values,
        instance.subdomain,
        contract.baseDomain,
        this.setupToken(instance.setupTokenEncrypted, instance.subdomain),
        instance.setupCompletedAt !== null,
        contract.setupPath,
        contract.subdomainPattern,
      ),
    };
  }

  /**
   * Entschlüsselt das Geheimnis des Einladungslinks — oder gibt `null`.
   *
   * `null` bei einem nicht lesbaren Wert (getauschter `CONTROL_CONFIG_KEY`)
   * ist hier RICHTIG und nicht still: Der Link fällt dann sichtbar weg, statt
   * mit einem kaputten Geheimnis angeboten zu werden, das auf der Instanz
   * abgewiesen würde. Der Grund steht im Log.
   */
  private setupToken(encrypted: string | null, subdomain: string): string | null {
    if (encrypted === null) return null;
    try {
      return this.crypto.decrypt(encrypted);
    } catch {
      this.logger.error(
        `Einladungsgeheimnis von ${subdomain} ist nicht entschlüsselbar. ` +
          'Wurde CONTROL_CONFIG_KEY getauscht? Der Einladungslink wird nicht ' +
          'angeboten.',
      );
      return null;
    }
  }

  /**
   * Ist die Subdomain frei? Geprüft wird an BEIDEN Orten.
   *
   * Das CRM allein genügt nicht: In Coolify kann eine Anwendung stehen, die
   * hier nie eingetragen wurde (genau der Fall, den der Abgleich als „verwaist"
   * meldet). Sie zu überschreiben wäre der stille Datenverlust, um den es geht.
   */
  async checkSubdomain(
    value: string,
    subscriptionId?: string,
  ): Promise<{ available: boolean; reason?: 'taken' | 'unverifiable' }> {
    const subdomain = normalizeSubdomain(value);
    const reason = subdomainError(subdomain);
    if (reason !== null) throw new SubdomainInvalidError(reason);
    const appSlug =
      subscriptionId === undefined
        ? undefined
        : (
            await this.prisma.subscription.findUnique({
              where: { id: subscriptionId },
              select: { app: { select: { slug: true } } },
            })
          )?.app.slug;
    const state = await this.availability(subdomain, appSlug);
    // `reason` trennt „gehört schon jemandem" von „ließ sich nicht prüfen":
    // `available` ist in beiden Fällen `false` (im Zweifel vergeben), die
    // Oberfläche aber soll das eine nicht als das andere melden.
    return state === 'free' ? { available: true } : { available: false, reason: state };
  }

  private async isTaken(subdomain: string, appSlug?: string): Promise<boolean> {
    return (await this.availability(subdomain, appSlug)) !== 'free';
  }

  private async availability(
    subdomain: string,
    appSlug?: string,
  ): Promise<'free' | 'taken' | 'unverifiable'> {
    // Eine gelöschte Instanz gibt die Subdomain wieder frei (partieller Unique-Index).
    const inCrm = await this.prisma.instance.findFirst({
      where: { subdomain, deletedAt: null },
      select: { id: true },
    });
    if (inCrm !== null) return 'taken';

    const fqdn = this.hostFor(subdomain, appSlug);
    try {
      const applications = await this.provisioners
        .get(this.provisioners.defaultName())
        .status();
      return applications.some(
        (a) => a.domains.includes(fqdn) || a.name === this.applicationName(subdomain, appSlug),
      )
        ? 'taken'
        : 'free';
    } catch (exception) {
      // COOLIFY NICHT ERREICHBAR HEISST NICHT „FREI".
      //
      // Eine Verfügbarkeitsprüfung, die im Ausfall „ja, nimm sie" antwortet,
      // ist gefährlicher als gar keine: Sie führt genau dann zum
      // Überschreiben, wenn ohnehin niemand hinsieht. Deshalb gilt die
      // Subdomain im Zweifel als vergeben, und das Anlegen scheitert später
      // ohnehin sichtbar.
      const reason = exception instanceof Error ? exception.message : String(exception);
      this.logger.error(
        `Verfügbarkeit von ${fqdn} nicht prüfbar (${reason}). Die Subdomain ` +
          'gilt vorsorglich als vergeben.',
      );
      return 'unverifiable';
    }
  }

  /**
   * SCHRITT 1 VON ZWEI: die Pflicht-Vorschau.
   *
   * Sie legt eine Zeile an, die der Anlege-Endpunkt später atomar verbraucht.
   * Ohne diese Zeile geht dort nichts durch — die Vorschau ist damit eine
   * Eigenschaft des Servers und keine Höflichkeit der Oberfläche (E3-9).
   *
   * Die Vorschau zeigt AUSSCHLIESSLICH NAMEN von Umgebungsvariablen, nie ihre
   * Werte: Der Kennzahlen-Token entsteht erst beim Anlegen und ist danach nur
   * noch verschlüsselt vorhanden.
   */
  /**
   * Lehnt ab, wenn für neue Instanzen keine Versanddaten hinterlegt sind.
   *
   * Nur wenn Coolify ÜBERHAUPT eingerichtet ist — fehlt schon das, meldet das
   * die bestehende Prüfung, und zwar mit dem richtigen Grund.
   */
  private checkSendData(): void {
    if (
      this.provisioners.isConfigured(this.provisioners.defaultName()) &&
      this.instanceContract.instanceSmtp() === null
    ) {
      throw new InstanceSendMissingError();
    }
  }

  async createPreview(
    subscriptionId: string,
    value: string,
    actor: Actor,
    source?: InquirySource,
  ): Promise<InstancePreviewResponse> {
    // Vor allem anderen: Eine Vorschau für etwas, das sich nicht anlegen
    // lässt, wäre ein Versprechen ohne Deckung.
    this.checkSendData();

    const subscription = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: {
        companyId: true,
        awaitingApproval: true,
        company: { select: { name: true } },
        app: { select: { slug: true } },
        instance: { select: { subdomain: true, deletedAt: true } },
      },
    });
    if (subscription === null) throw new SubscriptionNotFoundError();
    // Eine Buchung, die auf Freigabe wartet, bekommt ihre Instanz erst mit der Freigabe (`RegistrationService.approve`).
    if (subscription.awaitingApproval) throw new AwaitingApprovalError();
    // Eine gelöschte Instanz zählt nicht: ihre Zeile wird beim Anlegen wiederverwendet.
    if (subscription.instance !== null && subscription.instance.deletedAt === null) {
      throw new InstanceExistsAlreadyError(subscription.instance.subdomain);
    }
    const company = subscription.company;

    const subdomain = normalizeSubdomain(value);
    const reason = subdomainError(subdomain);
    if (reason !== null) throw new SubdomainInvalidError(reason);
    if (await this.isTaken(subdomain, subscription.app.slug)) {
      throw new SubdomainTakenError(subdomain);
    }

    const validUntil = new Date(Date.now() + PREVIEW_VALID_MINUTES * 60_000);
    const preview = await this.prisma.instancePreview.create({
      data: { subscriptionId, subdomain, validUntil },
    });

    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instancePreviewGenerated,
      objectType: 'Instance',
      objectId: null,
      afterValue: { companyId: subscription.companyId, subscriptionId, subdomain, previewId: preview.id },
      ip: source?.ip ?? null,
      userAgent: source?.userAgent ?? null,
    });

    const suggested = subdomainSuggestion(company.name);
    return {
      previewId: preview.id,
      subdomain,
      url: `https://${this.hostFor(subdomain, subscription.app.slug)}`,
      applicationName: this.applicationName(subdomain, subscription.app.slug),
      databaseName: DATABASE_NAME,
      environmentVariables: [...ENVIRONMENT_VARIABLES],
      validUntil: validUntil.toISOString(),
      deviatesBySuggestionFrom: subdomain !== suggested,
      suggestedSubdomain: suggested,
    };
  }

  /**
   * SCHRITT 2 VON ZWEI: anlegen — der erste der beiden erlaubten
   * Schreibvorgänge gegen eine Kundeninstanz.
   *
   * Die Anfrage wird ANGENOMMEN, nicht abgewartet: Der Aufrufer bekommt die
   * Antwort, sobald die `Instanz`-Zeile mit `wird_erstellt` steht. Der
   * minutenlange Teil (Coolify-Anlage, Deployment, Health-Check) läuft danach
   * im Hintergrund und schreibt seinen Zwischenstand nach `meldung` — genau
   * deshalb überlebt der Vorgang das Verlassen der Seite.
   *
   * DREI SCHRANKEN, jede gegen ein anderes Rennen:
   * 1. Die Vorschau wird ATOMAR verbraucht (`updateMany` mit `verwendetAm:
   *    null`). Zwei gleichzeitige Anfragen: genau eine gewinnt.
   * 2. `Instanz.companyId` ist `@unique` — zwei Instanzen je Organisation
   *    lässt die Datenbank nicht zu.
   * 3. `Instanz.subdomain` ist `@unique` — dieselbe Subdomain zweimal ebenso
   *    wenig.
   */
  async create(
    subscriptionId: string,
    value: string,
    actor: Actor,
    source?: InquirySource,
    /** Läuft in der Transaktion der Zeile, direkt davor (Grenzen, die mit dem Anlegen gesperrt werden müssen). */
    beforeCreate?: (tx: DbClient) => Promise<void>,
    /** Release-Tag, auf dem die Instanz entsteht; fehlt er, gilt die neueste bekannte Version (sonst der Standard-Branch). */
    version?: string,
  ): Promise<InstanceDetail> {
    const subdomain = normalizeSubdomain(value);
    const reason = subdomainError(subdomain);
    if (reason !== null) throw new SubdomainInvalidError(reason);

    const subscription = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: {
        companyId: true,
        awaitingApproval: true,
        app: { select: { slug: true, latestVersion: true } },
        company: { select: { contactEmail: true, contactName: true } },
        instance: { select: { id: true, subdomain: true, deletedAt: true } },
      },
    });
    if (subscription === null) throw new SubscriptionNotFoundError();
    if (subscription.awaitingApproval) throw new AwaitingApprovalError();
    if (subscription.instance !== null && subscription.instance.deletedAt === null) {
      throw new InstanceExistsAlreadyError(subscription.instance.subdomain);
    }
    // Eine gewünschte Version muss es als Release-Tag der App wirklich geben (frisch von der Quelle). Ist die Quelle
    // nicht erreichbar, gilt nur der gespeicherte `latestVersion` — ein Netzfehler darf das Anlegen nicht verhindern,
    // aber auch keine ungeprüfte Version durchlassen.
    if (version !== undefined) {
      try {
        const known = await this.releases.check(subscription.app.slug);
        if (!known.versions.includes(version)) throw new UnknownVersionError(version);
      } catch (exception) {
        if (!(exception instanceof ReleaseSourceError) || version !== subscription.app.latestVersion) throw exception;
        this.logger.warn(`Versionen von ${subscription.app.slug} nicht abrufbar, gespeicherte Version ${version} gilt: ${exception.message}`);
      }
    }
    // Ein Abo hat höchstens EINE Instanzzeile (`subscriptionId` unique). Hatte es eine gelöschte, wird diese Zeile für
    // die neue Instanz wiederverwendet; der Eckdatensatz der alten steht dann nur noch im Audit-Log (`instance.purged`).
    const revived = subscription.instance?.id ?? null;

    await consumePreview(this.prisma, subscriptionId, subdomain);

    // ZWEITE Verfügbarkeitsprüfung, NACH der Vorschau: zwischen Vorschau und
    // Bestätigung können Minuten liegen, und in dieser Zeit kann jemand
    // dieselbe Subdomain in Coolify angelegt haben.
    if (await this.isTaken(subdomain, subscription.app.slug)) {
      throw new SubdomainTakenError(subdomain);
    }

    // Und noch einmal hier: Zwischen Vorschau und Bestätigung kann die
    // Konfiguration sich ändern. Geprüft wird, BEVOR die Zeile entsteht.
    this.checkSendData();

    // Ohne Angabe gilt die wirklich neueste Version; der Tages-Cron kann hinterherhinken. Schlägt die Abfrage fehl,
    // bleibt es beim gespeicherten Wert — ein Netzfehler darf das Anlegen nicht verhindern. Erst hier, nach den
    // Ablehnungen ohne externe Abfrage und vor der Transaktion (keine externe Abfrage unter der Sperre).
    let pinned = version ?? subscription.app.latestVersion;
    if (version === undefined) {
      try {
        pinned = (await this.releases.check(subscription.app.slug)).latest ?? pinned;
      } catch (exception) {
        this.logger.warn(`Neueste Version von ${subscription.app.slug} nicht ermittelt: ${exception instanceof Error ? exception.message : String(exception)}`);
      }
    }

    const metricsToken = randomBytes(32).toString('hex');
    // Das Geheimnis des Einladungslinks ([K4]). Ohne es wäre der Link die frei
    // erratbare Adresse `/setup`, und wer die frische Subdomain zuerst
    // erreicht, würde Admin der Organisation.
    const setupToken = randomBytes(32).toString('hex');
    const instance = await this.prisma.$transaction((tx) => {
      const data = {
        subdomain,
        provider: this.provisioners.defaultName(),
        status: 'provisioning' as const,
        message: 'Anwendung wird beim Anbieter angelegt …',
        // Beide Geheimnisse liegen AB SOFORT nur verschlüsselt vor (AES-256-GCM
        // über den bestehenden KryptoService). Der Klartext existiert nur in
        // diesen Variablen, geht an Coolify und ist danach weg.
        metricsTokenEncrypted: this.crypto.encrypt(metricsToken),
        setupTokenEncrypted: this.crypto.encrypt(setupToken),
        // Die Instanz entsteht gepinnt; ohne bekannte Version folgt sie dem Standard-Branch.
        deployedVersion: pinned,
        updateState: 'idle' as const,
        updateMessage: null,
        updateStartedAt: null,
      };
      const make = () =>
        revived === null
          ? tx.instance.create({ data: { subscriptionId, ...data } })
          : tx.instance.updateMany({
              // Bedingt und gezählt: zwei gleichzeitige Anlagen beleben dieselbe Zeile nicht beide.
              where: { id: revived, deletedAt: { not: null } },
              data: {
                ...data,
                createdAt: new Date(),
                archivedAt: null,
                deletedAt: null,
                providerRef: null,
                environmentEncrypted: null,
                appVersion: null,
                lastMetricsFetchAt: null,
                setupCompletedAt: null,
              },
            }).then(async ({ count }) => {
              if (count !== 1) throw new InstanceExistsAlreadyError(subdomain);
              return tx.instance.findUniqueOrThrow({ where: { id: revived } });
            });
      return beforeCreate === undefined ? make() : beforeCreate(tx).then(make);
    });

    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceCreated,
      objectType: 'Instance',
      objectId: instance.id,
      // Kein Token, auch nicht verschlüsselt: `saeubereFuerAudit` entfernt
      // Feldnamen mit „token" ohnehin, aber er wird hier gar nicht erst
      // übergeben.
      afterValue: { companyId: subscription.companyId, subscriptionId, subdomain, status: 'provisioning' },
      ip: source?.ip ?? null,
      userAgent: source?.userAgent ?? null,
    });

    // Ab hier läuft es im Hintergrund weiter. Der Fehlerfall landet als
    // `meldung` an der Instanz — kein stiller Halbzustand (E3-12).
    void this.provisioning
      .executeFrom(
        instance.id,
        subdomain,
        { metricsToken, setupToken },
        instance.provider,
        subscription.app.slug,
        { email: subscription.company.contactEmail, name: subscription.company.contactName },
        instance.deployedVersion,
      )
      .catch((exception: unknown) => {
        const text = exception instanceof Error ? exception.message : String(exception);
        this.logger.error(`Aufbau von ${subdomain} abgebrochen: ${text}`);
      });

    return toInstanceDetail(
      instance,
      [],
      [],
      this.instanceContract.contract(subscription.app.slug).baseDomain,
      true,
    );
  }

  /**
   * Der zweite und letzte erlaubte Schreibvorgang: stoppen, letzte Sicherung
   * auslösen, Status setzen.
   *
   * ES WIRD NICHTS GELÖSCHT (R1/R4). Die Container werden angehalten, das
   * Datenvolumen bleibt. Es gibt keinen Codepfad zurück — die Wiederherstellung
   * ist ein Handgriff in Coolify und in `docs/operations/backup-and-recovery.md`
   * beschrieben.
   */
  async archive(
    subscriptionId: string,
    actor: Actor,
    source?: InquirySource,
  ): Promise<InstanceDetail> {
    const instance = await this.prisma.instance.findUnique({
      where: { subscriptionId },
    });
    if (instance === null) throw new InstanceNotFoundError();
    // Auch eine pausierte Instanz lässt sich archivieren (unbezahltes Abo wird beendet).
    if (instance.status !== 'active' && instance.status !== 'paused') {
      throw new InstanceStatusMismatchError(instance.status, 'active');
    }
    // Ein laufendes Update oder eine Übernahme würde die Anwendung nach dem Stoppen wieder starten.
    if (isBusy(instance)) throw new InstanceBusyError();

    // Bedingter Schreibvorgang: Wer zweimal klickt oder zwei Fenster offen
    // hat, löst den Coolify-Aufruf trotzdem nur einmal aus.
    //
    // ER WAR IMMER RICHTIG — und ein Rennen, das hier trotzdem sichtbar
    // wurde, hatte seine Ursache woanders: Der AUFBAU-Hintergrundlauf setzte
    // am Ende bedingungslos `status: 'aktiv'` und machte damit eine
    // zwischenzeitliche Archivierung rückgängig. Nachzulesen in
    // `instance-provisioning.service.ts`; hier stand vorübergehend eine Sperre, die
    // das Symptom behandelt hätte und nicht die Ursache.
    const adopted = await this.prisma.instance.updateMany({
      where: {
        id: instance.id,
        status: instance.status,
        // Atomar zur Vorprüfung oben: kein Stoppen unter einem Update oder einer Übernahme hindurch.
        AND: [
          { OR: [{ updateState: { not: 'running' } }, { updateStartedAt: { lt: new Date(Date.now() - UPDATE_STALE_MS) } }] },
          { OR: [{ adoptingSince: null }, { adoptingSince: { lt: new Date(Date.now() - ADOPT_STALE_MS) } }] },
        ],
      },
      // [H7]: „und gesichert" stand hier und war falsch — dieser Weg stösst
      // KEINE Sicherung an, er stoppt nur. Der Text geht in die Oberfläche;
      // wer ihn liest, verliesse sich auf eine Sicherung, die es nicht gibt.
      // Welcher Sicherungsstand tatsächlich vorliegt, steht in der Meldung,
      // die der Hintergrundlauf danach schreibt („Letzte Sicherung …").
      data: { status: 'stopped', message: 'Die Instanz wird gestoppt.' },
    });
    if (adopted.count !== 1) {
      throw new InstanceStatusMismatchError(instance.status, 'active');
    }

    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceArchived,
      objectType: 'Instance',
      objectId: instance.id,
      beforeValue: { status: instance.status },
      afterValue: { status: 'stopped', subdomain: instance.subdomain },
      ip: source?.ip ?? null,
      userAgent: source?.userAgent ?? null,
    });

    void this.provisioning.executeArchivingFrom(instance.id).catch((exception: unknown) => {
      const text = exception instanceof Error ? exception.message : String(exception);
      this.logger.error(`Archivierung von ${instance.subdomain} abgebrochen: ${text}`);
    });

    const state = await this.get(subscriptionId);
    if (state === null) throw new InstanceNotFoundError();
    return state;
  }

  /**
   * VERWIRFT EINE GESCHEITERTE ERSTELLUNG — den einzigen Weg aus der Sackgasse.
   *
   * WAS OHNE SIE PASSIERTE ([W4]): Scheiterte das Anlegen, blieb die Instanz
   * auf `wird_erstellt` stehen. `create` lehnte danach JEDEN weiteren Versuch
   * ab („Instanz besteht bereits"), und einen Löschpfad gibt es bewusst nicht.
   * Die Organisation war damit dauerhaft ohne Instanz UND ohne Weg zu einer.
   *
   * WARUM DAS KEINE DRITTE SCHREIBOPERATION IST (R1): Diese Handlung fasst
   * Coolify NICHT AN. Sie ist überhaupt nur erlaubt, wenn dort GAR NICHTS
   * entstanden ist — kein `providerRef`. Was verworfen wird, ist eine
   * Zeile über einen Vorgang, der nie stattgefunden hat.
   *
   * WARUM SIE TROTZDEM LÖSCHT UND NICHT NUR EINEN STATUS SETZT: `Instanz`
   * hängt mit `@unique` an der Organisation. Eine stehengelassene Zeile — in
   * welchem Status auch immer — blockiert jede neue Instanz für immer. Der
   * Nachweis geht dabei nicht verloren: Audit-Eintrag und Systemnotiz stehen
   * VOR dem Verwerfen und überleben es (R6).
   *
   * VIER BEDINGUNGEN, alle serverseitig geprüft:
   * 1. Status ist `wird_erstellt` — eine laufende oder archivierte Instanz
   *    wird hier niemals angefasst.
   * 2. In Coolify existiert nichts — entweder nie angelegt
   *    (`providerRef === null`) oder dort nachweislich von Hand
   *    entfernt (Coolify antwortet 404). Ein Ausfall zählt NICHT als entfernt.
   * 3. Es hängen keine Kennzahlen daran.
   * 4. Es hängen keine Sicherungen daran.
   */
  async discardCreation(
    subscriptionId: string,
    actor: Actor,
    source?: InquirySource,
  ): Promise<{ discarded: true }> {
    const instance = await this.prisma.instance.findUnique({
      where: { subscriptionId },
      select: {
        id: true,
        subscription: { select: { companyId: true, app: { select: { slug: true } } } },
        subdomain: true,
        status: true,
        message: true,
        provider: true,
        providerRef: true,
        _count: { select: { metrics: true, backups: true } },
      },
    });
    if (instance === null) throw new InstanceNotFoundError();

    if (instance.status !== 'provisioning') {
      throw new DiscardNotPossibleError(
        'Verwerfen geht nur, solange die Erstellung nicht abgeschlossen ist. ' +
          'Eine laufende Instanz wird archiviert, nicht verworfen.',
      );
    }
    // =================================================================
    // STEHT IN COOLIFY NOCH ETWAS? — gelesen, nicht vermutet
    // =================================================================
    //
    // Hier stand nur `providerRef !== null` → ablehnen. Die Meldung
    // verlangte „dort von Hand aufräumen" — und danach ging es TROTZDEM nicht
    // weiter: Die Kennung blieb in der Zeile stehen, auch wenn die Anwendung
    // in Coolify längst gelöscht war. Die Anweisung führte in eine zweite
    // Sackgasse. Gemessen am 11.09.2026 an einer Kundeninstanz.
    //
    // Jetzt wird GEFRAGT. Kennt Coolify die Anwendung nicht mehr (404), ist
    // der Zustand derselbe wie „nie angelegt", und Verwerfen ist erlaubt.
    // Coolify wird dabei NUR GELESEN (R1).
    //
    // EIN AUSFALL IST KEIN „WEG" ([K2]). Wirft die Abfrage, bleibt es bei der
    // Ablehnung — sonst würde ein nicht erreichbares Coolify zur Freigabe,
    // und die Zeile verschwände neben einer laufenden Anwendung.
    let fromHandRemoved = false;
    if (instance.providerRef !== null) {
      let present: boolean;
      try {
        present =
          (await this.provisioners.get(instance.provider).status(instance.providerRef)) !== null;
      } catch {
        throw new DiscardNotPossibleError(
          'Der Anbieter ist gerade nicht erreichbar. Ob die Anwendung ' +
            `${this.applicationName(instance.subdomain, instance.subscription.app.slug)} dort noch steht, lässt sich deshalb ` +
            'nicht prüfen — bitte später noch einmal versuchen.',
        );
      }
      if (present) {
        throw new DiscardNotPossibleError(
          `Beim Anbieter steht noch die Anwendung ${this.applicationName(instance.subdomain, instance.subscription.app.slug)} ` +
            `(${instance.providerRef}). Lösche sie dort von Hand — danach ` +
            'lässt sich die Erstellung hier verwerfen. Dieses System fasst sie ' +
            'selbst nicht an.',
        );
      }
      fromHandRemoved = true;
    }
    if (instance._count.metrics > 0 || instance._count.backups > 0) {
      throw new DiscardNotPossibleError(
        'An dieser Instanz hängen bereits Kennzahlen oder Sicherungen. Sie ' +
          'wird nicht verworfen — der Nachweis bleibt.',
      );
    }

    // Nachweis ZUERST. Er überlebt das Verwerfen; die Zeile nicht.
    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceCreationDiscarded,
      objectType: 'Instance',
      objectId: instance.id,
      beforeValue: {
        subdomain: instance.subdomain,
        status: instance.status,
        message: instance.message,
        providerRef: instance.providerRef,
        fromHandRemoved,
      },
      ip: source?.ip ?? null,
      userAgent: source?.userAgent ?? null,
    });
    await writeSystemNote(
      this.prisma,
      instance.subscription.companyId,
      fromHandRemoved
        ? `Die Erstellung der Instanz ${instance.subdomain} wurde verworfen. Die ` +
            'halb angelegte Anwendung war beim Anbieter bereits von Hand entfernt; ' +
            'dieses System hat dort nichts angefasst. Eine neue Instanz lässt ' +
            'sich jetzt wieder anlegen.'
        : `Die Erstellung der Instanz ${instance.subdomain} wurde verworfen. ` +
            'Beim Anbieter war nichts entstanden, dort wurde nichts angefasst. Eine ' +
            'neue Instanz lässt sich jetzt wieder anlegen.',
    );

    // Bedingt: Wer zweimal klickt, verwirft trotzdem nur einmal — und wenn
    // der Hintergrundaufbau die Zeile zwischenzeitlich weitergebracht hat,
    // trifft die Bedingung nicht mehr zu und es passiert nichts.
    const result = await this.prisma.instance.deleteMany({
      where: {
        id: instance.id,
        status: 'provisioning',
        // DIESELBE Kennung, die eben geprüft wurde — nicht mehr pauschal
        // `null`. Hat der Hintergrundaufbau inzwischen eine andere
        // eingetragen, trifft die Bedingung nicht, und es passiert nichts.
        providerRef: instance.providerRef,
      },
    });
    if (result.count !== 1) {
      throw new DiscardNotPossibleError(
        'Die Erstellung ist zwischenzeitlich weitergelaufen. Lade die Seite ' +
          'neu und sieh dir den aktuellen Stand an.',
      );
    }
    return { discarded: true };
  }

  /**
   * =====================================================================
   * „ERNEUT PRÜFEN" — ausgerollt, aber noch nicht erreichbar
   * =====================================================================
   *
   * DREI BEDINGUNGEN, alle serverseitig: Die Instanz ist noch im Aufbau, in
   * Coolify steht ihre Anwendung, und der Aufbau hat genau mit
   * „Erreichbarkeit ausstehend" aufgehört. Jeder andere Zustand — läuft
   * noch, gescheitert, längst aktiv — wird abgewiesen.
   *
   * Es wird NUR die Instanz gefragt, nicht Coolify angefasst (R1).
   */
  async checkReachability(
    subscriptionId: string,
    actor: Actor,
  ): Promise<{ reachable: boolean }> {
    const instance = await this.prisma.instance.findUnique({
      where: { subscriptionId },
      select: {
        id: true,
        subdomain: true,
        status: true,
        message: true,
        providerRef: true,
        subscription: { select: { app: { select: { slug: true } } } },
      },
    });
    if (instance === null) throw new InstanceNotFoundError();
    if (
      instance.status !== 'provisioning' ||
      instance.providerRef === null ||
      !(instance.message ?? '').startsWith(REACHABILITY_PENDING)
    ) {
      throw new ReachabilityNotCheckableError();
    }
    const reachable = await this.provisioning.checkReachability(
      instance.id,
      instance.subdomain,
      actor,
      instance.subscription.app.slug,
    );
    return { reachable };
  }

  /**
   * Alle Instanzen für die Übersicht „Instanzen".
   *
   * Sortiert nach Subdomain — eine Instanz sucht man an ihrer Adresse. Keine
   * Geheimnisse und keine Kennzahlen: Die Liste ist ein Wegweiser in die
   * Organisation, keine zweite Detailseite.
   */
  async all(
    filter: { deleted?: 'exclude' | 'include' | 'only'; companyId?: string } = {},
  ): Promise<InstanceListenEntry[]> {
    const deleted = filter.deleted ?? 'exclude';
    const rows = await this.prisma.instance.findMany({
      where: {
        ...(deleted === 'exclude' ? { deletedAt: null } : deleted === 'only' ? { deletedAt: { not: null } } : {}),
        ...(filter.companyId !== undefined ? { subscription: { companyId: filter.companyId } } : {}),
      },
      orderBy: { subdomain: 'asc' },
      select: {
        id: true,
        subdomain: true,
        status: true,
        createdAt: true,
        archivedAt: true,
        deletedAt: true,
        appVersion: true,
        deployedVersion: true,
        subscription: {
          select: { company: { select: { id: true, name: true } }, app: { select: { slug: true, latestVersion: true } } },
        },
      },
    });
    if (rows.length === 0) return [];

    // KEIN N+1: Sicherung und Kennzahl kommen je in EINER gruppierten Abfrage
    // für alle Zeilen, nicht je Instanz. Die Kennzahlen-Historie wächst um
    // eine Zeile je Tag; sie ganz zu laden, nur um die jüngste zu finden,
    // wäre genau der falsche Weg.
    const ids = rows.map((row) => row.id);
    const lastBackups = await this.prisma.backup.groupBy({
      by: ['instanceId'],
      where: { instanceId: { in: ids } },
      _max: { date: true },
    });
    const lastMetrics = await this.prisma.metric.groupBy({
      by: ['instanceId'],
      where: { instanceId: { in: ids }, fetchSuccessful: true },
      _max: { date: true },
    });
    const latest = lastMetrics.length
      ? await this.prisma.metric.findMany({
          where: {
            OR: lastMetrics.flatMap((m) =>
              m._max.date === null
                ? []
                : [{ instanceId: m.instanceId, date: m._max.date }],
            ),
            fetchSuccessful: true,
          },
          select: { instanceId: true, activePersons: true },
        })
      : [];
    const backupDay = new Map(
      lastBackups.map((b) => [
        b.instanceId,
        b._max.date === null ? null : dateStringFromDate(b._max.date),
      ]),
    );
    const persons = new Map(latest.map((m) => [m.instanceId, m.activePersons]));
    const limit = datePlusDays(today(), -BACKUP_MISSING_AFTER_DAYS);

    return rows.map((row) => {
      const lastBackupAt = backupDay.get(row.id) ?? null;
      const active = row.status === 'active';
      return {
        id: row.id,
        subdomain: row.subdomain,
        url: `https://${this.hostFor(row.subdomain, row.subscription.app.slug)}`,
        status: row.status as InstanceListenEntry['status'],
        createdAt: row.createdAt.toISOString(),
        archivedAt: row.archivedAt === null ? null : dateStringFromDate(row.archivedAt),
        deletedAt: row.deletedAt === null ? null : dateStringFromDate(row.deletedAt),
        company: row.subscription.company,
        appSlug: row.subscription.app.slug,
        appVersion: row.appVersion,
        deployedVersion: row.deployedVersion,
        latestVersion: row.subscription.app.latestVersion,
        updateAvailable: active && updateAvailable(row.deployedVersion, row.subscription.app.latestVersion),
        activePersons: active ? (persons.get(row.id) ?? null) : null,
        lastBackupAt,
        // Dieselbe Aussage wie `toBackup` und die Aufgabe „Sicherung
        // überfällig": nie gesichert oder älter als die Frist — aber nur bei
        // einer laufenden Instanz.
        backupMissing: active && (lastBackupAt === null || lastBackupAt < limit),
      };
    });
  }

  /** Der Vorschlag aus dem Organisationsnamen, für das leere Formularfeld. */
  async suggestion(companyId: string): Promise<{ subdomain: string }> {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { name: true },
    });
    if (company === null) throw new CompanyNotFoundError();
    return { subdomain: subdomainSuggestion(company.name) };
  }
}

/** Der heutige Tag als `Date` mit Nullzeit — für `@db.Date`-Spalten. */
export function todayAsDate(): Date {
  return toDate(today());
}

/** `YYYY-MM-DD` aus einem `@db.Date`-Wert. */
export function dayFrom(value: Date): string {
  return dateStringFromDate(value);
}
