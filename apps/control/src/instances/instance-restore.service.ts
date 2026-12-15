import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '.prisma/control-client';
import { today } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { BackupAgentClient, scrub } from '../backup-settings/backup-agent.client';
import {
  BackupAgentUnavailableError,
  BackupNotDeclaredError,
} from '../backup-settings/backup-agent.errors';
import type { AgentInstance, AgentJob } from '../backup-settings/backup-agent.types';
import type { InquirySource } from '../common/inquiry-source';
import { InstanceContractService, instanceHost } from './instance-contract.service';
import { normalizeSubdomain, subdomainError, SUBDOMAIN_MAX } from './subdomain';
import { CryptoService } from '../crypto/crypto.service';
import { composeProjectFor, type BackupManifest } from '../manifest/sections/provisioning';
import { ManifestService } from '../manifest/manifest.service';
import { writeSystemNote } from '../notes/system-note';
import { PrismaService } from '../prisma/prisma.service';
import { ProvisioningFailedError, WAIT, type Wait } from '../provisioning/provisioner';
import { ProvisionerRegistry } from '../provisioning/provisioner-registry';
import { agentInstanceFor } from './backup-plan';
import { buildInstanceEnvironment } from './instance-environment';
import {
  AdoptStopFailedError,
  AdoptStateUnclearError,
  AdoptUndoFailedError,
  AdoptSwapFailedError,
  BackupNotFoundError,
  BackupNotRestorableError,
  BackupPlanIncompleteError,
  RestoreConfirmationError,
  RestoreInProgressError,
  RestoreNotAdoptableError,
  RestoreNotFoundError,
  RestoreTokensMissingError,
} from './instance-restore.errors';
import { HEALTH_CHECK, HEALTH_INTERVAL_MS, type HealthCheck } from './instance-provisioning.service';
import {
  InstanceNotFoundError,
  InstanceSendMissingError,
  InstanceStatusMismatchError,
  SubdomainInvalidError,
  SubdomainTakenError,
} from './instance.errors';
import { ADOPT_STALE_MS, HEALTH_TIMEOUT_S, UPDATE_STALE_MS } from './instance.rules';
import { InstanceService } from './instance.service';
import type { RestoreStartDto } from './dto/instance-backup.dto';

/** Wie oft und wie lange der Agent-Auftrag abgefragt wird. */
export const RESTORE_POLL_INTERVAL_MS = 5_000;
export const RESTORE_POLL_MAX_ATTEMPTS = 720; // eine Stunde
/** So viele Abfragen in Folge dürfen scheitern, bevor die Wiederherstellung als gescheitert gilt. */
export const RESTORE_POLL_MAX_FAILURES = 12;

export interface RestoreView {
  id: string;
  instanceId: string;
  backupId: string;
  newSubdomain: string;
  /** provisioning | restoring | ready | failed | adopted */
  status: string;
  message: string | null;
  createdAt: string;
  adoptedAt: string | null;
}

interface Actor {
  userId: string | null;
  name: string;
}

interface Swap {
  provider: string;
  oldRef: string | null;
  wasActive: boolean;
  newRef: string;
  version: string | null;
  healthPath: string;
  originalHost: string;
  renamedHost: string;
  interimHost: string;
}

/** `JJJJMMTT` des heutigen Tages — für die Zwischenadresse und die umbenannte alte Domain. */
function stamp(): string {
  return today().replace(/-/g, '');
}

/** `JJJJMMTThhmmss`: macht die umbenannte alte Domain auch bei einer zweiten Übernahme am selben Tag eindeutig. */
function stampWithTime(): string {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${stamp()}${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** `<Stamm><Anhang>`, der Stamm wird gekürzt, damit das Ergebnis höchstens SUBDOMAIN_MAX Zeichen hat. */
export function withSuffix(stem: string, suffix: string): string {
  return stem.slice(0, SUBDOMAIN_MAX - suffix.length).replace(/-+$/, '') + suffix;
}

/**
 * Bleibt die Adresse bei der Übernahme erhalten? Nur, wenn der Sicherungsplan der App nicht an der Subdomain hängt:
 * Nach dem Umhängen heißt die Instanz wieder wie vorher, die wiederhergestellte Anwendung läuft aber unter einem
 * anderen Namen — bei einem Compose-Projektnamen aus `{subdomain}` zeigte der Plan danach auf die ALTE, gestoppte
 * Anwendung. Dort bleibt es beim bisherigen Weg (Übernahme unter der Zwischenadresse).
 */
export function keepsAddress(declaration: BackupManifest): boolean {
  return /\{applicationId\}/.test(declaration.composeProjectPattern) && !/\{subdomain\}/.test(declaration.composeProjectPattern);
}

function viewOf(row: {
  id: string;
  instanceId: string;
  backupId: string;
  newSubdomain: string;
  status: string;
  message: string | null;
  createdAt: Date;
  adoptedAt: Date | null;
}): RestoreView {
  return {
    id: row.id,
    instanceId: row.instanceId,
    backupId: row.backupId,
    newSubdomain: row.newSubdomain,
    status: row.status,
    message: row.message,
    createdAt: row.createdAt.toISOString(),
    adoptedAt: row.adoptedAt?.toISOString() ?? null,
  };
}

/**
 * Wiederherstellung einer Sicherung als NEUE Instanz — und ihre Übernahme.
 *
 * ABLAUF: Prüfungen → Zeile `InstanceRestore` (`provisioning`) → NEUE
 * Coolify-Anwendung über den Provisioner (nur `create`, KEINE neue
 * `Instance`-Zeile, denn `companyId` ist eindeutig) → Agent-Auftrag „restore"
 * (`restoring`) → Gesundheitsprüfung → `ready`. Die alte Instanz bleibt
 * unberührt, bis ein Mensch die Übernahme auslöst.
 *
 * DER PRIVATE age-SCHLÜSSEL (`ageIdentity`) ist WRITE-ONLY: Er lebt nur als
 * Argument dieser Methoden im Arbeitsspeicher, geht an den Agent und wird nie
 * gespeichert, protokolliert oder zurückgegeben; Fehlertexte werden von ihm
 * gesäubert.
 *
 * NICHTS WIRD GELÖSCHT (R1/R4). Die Übernahme STOPPT die alte Instanz und stellt
 * Kennungen um; die alte Anwendung und ihre Daten bleiben in Coolify.
 */
@Injectable()
export class InstanceRestoreService {
  private readonly logger = new Logger(InstanceRestoreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly instanceContract: InstanceContractService,
    private readonly provisioners: ProvisionerRegistry,
    @Inject(WAIT) private readonly wait: Wait,
    @Inject(HEALTH_CHECK) private readonly checkHealth: HealthCheck,
    private readonly crypto: CryptoService,
    private readonly instances: InstanceService,
    private readonly agent: BackupAgentClient,
    private readonly manifest: ManifestService,
  ) {}

  async list(instanceId: string): Promise<RestoreView[]> {
    // Eine gelöschte Instanz (Eckdatensatz) hat nichts mehr, woraus sich etwas wiederherstellen ließe.
    const exists = await this.prisma.instance.findFirst({
      where: { id: instanceId, deletedAt: null },
      select: { id: true },
    });
    if (exists === null) throw new InstanceNotFoundError();
    const rows = await this.prisma.instanceRestore.findMany({
      where: { instanceId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map(viewOf);
  }

  /** Prüft alles Prüfbare, legt die Zeile an und startet den Hintergrundlauf. */
  async start(
    instanceId: string,
    dto: RestoreStartDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<RestoreView> {
    const instance = await this.prisma.instance.findFirst({
      where: { id: instanceId, deletedAt: null },
      select: {
        id: true,
        subdomain: true,
        provider: true,
        status: true,
        metricsTokenEncrypted: true,
        setupTokenEncrypted: true,
        environmentEncrypted: true,
        deployedVersion: true,
        subscriptionId: true,
        subscription: { select: { app: { select: { slug: true } } } },
      },
    });
    if (instance === null) throw new InstanceNotFoundError();
    const appSlug = instance.subscription.app.slug;
    if (instance.status === 'provisioning') {
      throw new InstanceStatusMismatchError(instance.status, 'active|stopped|archived');
    }

    // Die Bestätigung gilt dieser Instanz — ein Tippfehler startet nichts.
    if (dto.confirmName.trim().toLowerCase() !== instance.subdomain) {
      throw new RestoreConfirmationError();
    }

    // Ohne Angabe: die jüngste Sicherung, die sich wiederherstellen lässt (Standard „letzte Nacht").
    const backup = await this.prisma.backup.findFirst({
      where:
        dto.backupId !== undefined
          ? { id: dto.backupId, instanceId }
          : { instanceId, kind: 'instance', status: 'ok', objectKey: { not: null }, sha256: { not: null } },
      orderBy: { date: 'desc' },
      select: { id: true, kind: true, objectKey: true, status: true, sha256: true, uploadsSha256: true },
    });
    if (backup === null) throw new BackupNotFoundError();
    // Ohne die gemeldete Prüfsumme gibt es nichts, womit der Agent die Echtheit der Sicherung gegen
    // den Speicher belegen könnte; solche Altzeilen werden nicht wiederhergestellt.
    if (
      backup.kind !== 'instance' ||
      backup.objectKey === null ||
      backup.status !== 'ok' ||
      backup.sha256 === null
    ) {
      throw new BackupNotRestorableError();
    }

    const declaration = this.manifest.app(appSlug)?.provisioning.backup ?? null;
    if (declaration === null) throw new BackupNotDeclaredError();

    const newSubdomain = normalizeSubdomain(dto.newSubdomain ?? withSuffix(instance.subdomain, `-r${stampWithTime()}`));
    const reason = subdomainError(newSubdomain);
    if (reason !== null) throw new SubdomainInvalidError(reason);
    // CRM UND Anbieter (im Zweifel „vergeben"), plus bereits geplante Wiederherstellungen.
    const free = await this.instances.checkSubdomain(newSubdomain, instance.subscriptionId);
    const planned = await this.prisma.instanceRestore.findUnique({
      where: { newSubdomain },
      select: { id: true },
    });
    if (!free.available || planned !== null) throw new SubdomainTakenError(newSubdomain);

    const running = await this.prisma.instanceRestore.findFirst({
      where: { instanceId, status: { in: ['provisioning', 'restoring'] } },
      select: { id: true },
    });
    if (running !== null) throw new RestoreInProgressError();

    // Die neue Anwendung bekommt dieselben Geheimnisse wie die alte, damit die
    // Instanz-Zeile nach der Übernahme ohne Umschlüsseln weiterpasst.
    const secrets = this.tokensOf(instance);
    if (
      this.provisioners.isConfigured(instance.provider) &&
      this.instanceContract.instanceSmtp() === null
    ) {
      throw new InstanceSendMissingError();
    }

    let row;
    try {
      row = await this.prisma.instanceRestore.create({
        data: {
          instanceId,
          backupId: backup.id,
          newSubdomain,
          status: 'provisioning',
          message: 'Neue Anwendung wird beim Anbieter angelegt …',
        },
      });
    } catch (exception) {
      if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2002') {
        throw new SubdomainTakenError(newSubdomain);
      }
      throw exception;
    }

    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceRestoreStarted,
      objectType: 'Instance',
      objectId: instanceId,
      // Bewusst OHNE Schlüssel; objectKey ist kein Geheimnis.
      afterValue: {
        restoreId: row.id,
        backupId: backup.id,
        objectKey: backup.objectKey,
        newSubdomain,
        fromSubdomain: instance.subdomain,
      },
      ip: source.ip,
      userAgent: source.userAgent,
    });

    const objectKey = backup.objectKey;
    const sha256 = backup.sha256;
    const original = {
      subdomain: instance.subdomain,
      version: instance.deployedVersion,
      keepAddress: keepsAddress(declaration),
      organisation: this.organisationOf(instance.environmentEncrypted),
    };
    void this.carryOut(row.id, newSubdomain, objectKey, sha256, backup.uploadsSha256, dto.ageIdentity, secrets, instance.provider, appSlug, original).catch(
      (exception: unknown) => {
        const text = exception instanceof Error ? exception.message : String(exception);
        this.logger.error(`Wiederherstellung ${row.id} abgebrochen: ${scrub(text, [dto.ageIdentity])}`);
      },
    );
    return viewOf(row);
  }

  /**
   * Übernahme: die alte Instanz wird GESTOPPT (nie gelöscht), danach stellt eine
   * Transaktion die Kennungen der Instanz-Zeile auf die wiederhergestellte Anwendung um. Die alten Werte stehen im
   * Audit-Log.
   *
   * DIE ADRESSE BLEIBT (sofern `keepsAddress`): Die alte Anwendung bekommt die Domain `<sub>-alt-<Datum>`, die
   * wiederhergestellte die Original-Subdomain und wird neu ausgerollt. Scheitert das Umhängen, wird die alte Anwendung
   * wieder unter ihre Domain gestellt und gestartet. Die alte Anwendung wird nie gelöscht.
   */
  async adopt(
    instanceId: string,
    restoreId: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<RestoreView> {
    const restore = await this.prisma.instanceRestore.findFirst({
      where: { id: restoreId, instanceId },
    });
    if (restore === null) throw new RestoreNotFoundError();
    if (restore.status !== 'ready' || restore.providerRef === null) {
      throw new RestoreNotAdoptableError(
        'Nur eine Wiederherstellung im Zustand „bereit" lässt sich übernehmen.',
      );
    }
    const old = await this.prisma.instance.findFirst({
      where: { id: instanceId, deletedAt: null },
      include: { subscription: { select: { companyId: true, app: { select: { slug: true } } } } },
    });
    if (old === null) throw new InstanceNotFoundError();
    if (old.status === 'provisioning') {
      throw new InstanceStatusMismatchError(old.status, 'active|stopped|archived');
    }

    // 0. ANSPRUCH ZUERST, auf der INSTANZ: ein bedingtes Update setzt `adoptingSince`, aber nur wenn weder eine andere
    //    Übernahme (jüngerer Stempel) noch ein Update (`running`) läuft und die Zeile noch so aussieht wie gelesen. Wer
    //    es nicht bekommt, endet hier ohne Anbieteraufruf. Ein Stempel älter als eine Stunde gilt als abgestürzt.
    const stamp = new Date();
    const claimed = await this.prisma.instance.updateMany({
      where: {
        id: instanceId,
        deletedAt: null,
        subdomain: old.subdomain,
        providerRef: old.providerRef,
        status: old.status,
        AND: [
          { OR: [{ adoptingSince: null }, { adoptingSince: { lt: new Date(Date.now() - ADOPT_STALE_MS) } }] },
          { OR: [{ updateState: { not: 'running' } }, { updateStartedAt: { lt: new Date(Date.now() - UPDATE_STALE_MS) } }] },
        ],
      },
      data: { adoptingSince: stamp },
    });
    if (claimed.count !== 1) {
      throw new RestoreNotAdoptableError('Für diese Instanz läuft gerade eine Übernahme oder ein Update, oder sie hat sich geändert.');
    }
    const release = () =>
      this.prisma.instance.updateMany({ where: { id: instanceId, adoptingSince: stamp }, data: { adoptingSince: null } }).catch((exception: unknown) => {
        this.logger.error(`Übernahme ${restoreId}: Sperre nicht freigegeben: ${scrub(exception instanceof Error ? exception.message : String(exception))}`);
      });

    // Nach dem Anspruch noch einmal lesen: bis hierher kann sich die Wiederherstellung geändert haben, und eine
    // Anwendung, die schon die der Instanz ist, darf nie gegen sich selbst „übernommen“ werden.
    const current = await this.prisma.instanceRestore.findUnique({ where: { id: restoreId }, select: { status: true, providerRef: true } });
    if (current === null || current.status !== 'ready' || current.providerRef === null || current.providerRef !== restore.providerRef || current.providerRef === old.providerRef) {
      await release();
      throw new RestoreNotAdoptableError('Die Wiederherstellung hat sich inzwischen geändert; die Übernahme wurde nicht ausgeführt.');
    }

    // 1. Die alte Instanz anhalten. Scheitert das, ist NICHTS umgestellt.
    //    Stoppen ist wiederholbar; ein zweiter, gleichzeitiger Aufruf gewinnt
    //    nicht gegen die bedingte Umstellung unten.
    if (old.providerRef !== null && (old.status === 'active' || old.status === 'stopped')) {
      try {
        await this.provisioners.get(old.provider).stop(old.providerRef);
      } catch (exception) {
        const text = exception instanceof Error ? exception.message : String(exception);
        this.logger.error(`Übernahme ${restoreId}: alte Instanz nicht stoppbar: ${scrub(text)}`);
        await release();
        throw new AdoptStopFailedError();
      }
    }

    // 1b. Die Adresse umhängen: alte Domain umbenennen, neue Anwendung unter die Original-Subdomain, neu ausrollen.
    const slug = old.subscription.app.slug;
    const declaration = this.manifest.app(slug)?.provisioning.backup ?? null;
    const keep = declaration !== null && keepsAddress(declaration);
    const contract = this.instanceContract.contract(slug);
    const originalHost = instanceHost(contract, old.subdomain);
    const renamedHost = instanceHost(contract, withSuffix(old.subdomain, `-alt-${stampWithTime()}`));
    const swap = {
      provider: old.provider,
      oldRef: old.providerRef,
      wasActive: old.status === 'active',
      newRef: restore.providerRef,
      version: old.deployedVersion,
      healthPath: contract.healthPath,
      originalHost,
      renamedHost,
      interimHost: instanceHost(contract, restore.newSubdomain),
    };
    const unclear = async (): Promise<void> => {
      await this.audit
        .log({
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.instanceRestoreUnclear,
          objectType: 'Instance',
          objectId: instanceId,
          beforeValue: { subdomain: old.subdomain, providerRef: old.providerRef },
          afterValue: { restoreId, restoreProviderRef: restore.providerRef },
          ip: source.ip,
          userAgent: source.userAgent,
        })
        .catch(() => undefined);
    };
    if (keep) {
      try {
        await this.swapAddress(swap);
      } catch (exception) {
        // Gelang der Rückweg nicht, bleibt die Sperre stehen und der Fall steht im Audit-Log.
        if (exception instanceof AdoptSwapFailedError && !exception.restored) {
          await unclear();
          throw new AdoptUndoFailedError();
        }
        await release();
        throw exception;
      }
    }

    const before = {
      subdomain: old.subdomain,
      providerRef: old.providerRef,
      status: old.status,
      ...(keep ? { domain: originalHost } : {}),
    };
    const after = {
      subdomain: keep ? old.subdomain : restore.newSubdomain,
      providerRef: restore.providerRef,
      // Ohne Einladung mit Absicht: Die wiederhergestellte Instanz ist schon eingerichtet; ein neuer Einrichtungslink
      // wäre wirkungslos (`invitationLinkFrom` liefert bei abgeschlossener Einrichtung keinen Link).
      status: 'active',
      ...(keep ? { domain: originalHost, oldDomain: renamedHost, interimSubdomain: restore.newSubdomain } : {}),
    };

    // 2. ALLES oder nichts: Zeile umstellen, Wiederherstellung abschließen,
    //    Audit und Verlauf — in EINER Transaktion.
    try {
      await this.prisma.$transaction(async (tx) => {
        const adopted = await tx.instanceRestore.updateMany({
          where: { id: restoreId, instanceId, status: 'ready' },
          // Bewusster Tausch: Die Instanz bekommt die neue Umgebung, die alte bleibt
          // verschlüsselt an dieser Zeile, bis die Löschung (Purge) sie mit entfernt.
          data: {
            status: 'adopted',
            adoptedAt: new Date(),
            message: 'Übernommen.',
            environmentEncrypted: old.environmentEncrypted,
          },
        });
        if (adopted.count !== 1) {
          throw new RestoreNotAdoptableError('Die Wiederherstellung wurde bereits übernommen.');
        }
        const moved = await tx.instance.updateMany({
          // Nur, wenn die Zeile noch so aussieht wie vorhin gelesen.
          where: {
            id: instanceId,
            subdomain: old.subdomain,
            providerRef: old.providerRef,
          },
          data: {
            subdomain: after.subdomain,
            providerRef: after.providerRef,
            environmentEncrypted: restore.environmentEncrypted,
            adoptingSince: null,
            status: 'active',
            archivedAt: null,
            message: null,
          },
        });
        if (moved.count !== 1) {
          throw new RestoreNotAdoptableError(
            'Die Instanz hat sich inzwischen geändert; die Übernahme wurde nicht ausgeführt.',
          );
        }
        // Die Instanz hat den Stand der Sicherung: Der letzte Abgleichsstand gilt nicht mehr. Ohne ihn und mit vorgemerktem
        // Schreiben setzt sich im nächsten Lauf der Stand der Verwaltung durch.
        const syncRow = await tx.organisationSync.findUnique({ where: { instanceId }, select: { id: true } });
        if (syncRow !== null) {
          await tx.organisationSync.update({
            where: { id: syncRow.id },
            data: { lastSent: Prisma.DbNull, pushPending: true, pullPending: false, nextAttemptAt: null, attempts: 0, pendingSince: new Date() },
          });
        }
        // Der Stand der Verwaltung gilt als der jüngere (der der Sicherung ist älter als jetzt).
        await tx.company.update({ where: { id: old.subscription.companyId }, data: { organisationChangedAt: new Date() } });
        await this.audit.log(
          {
            userId: actor.userId,
            actor: actor.name,
            action: AUDIT_ACTION.instanceRestoreAdopted,
            objectType: 'Instance',
            objectId: instanceId,
            beforeValue: before,
            afterValue: { ...after, restoreId },
            ip: source.ip,
            userAgent: source.userAgent,
          },
          tx,
        );
        await writeSystemNote(
          tx,
          old.subscription.companyId,
          (keep
            ? `Wiederhergestellte Instanz übernommen: Die Adresse ${originalHost} bleibt. ` +
              `Die alte Anwendung wurde gestoppt, ihre Domain in ${renamedHost} umbenannt, NICHT gelöscht; sie steht weiterhin beim Anbieter.`
            : `Wiederhergestellte Instanz übernommen: ${old.subdomain} → ${restore.newSubdomain}. ` +
              'Die alte Anwendung wurde gestoppt, NICHT gelöscht; sie steht weiterhin beim Anbieter.'),
        );
      });
    } catch (exception) {
      // Nach dem Umhängen darf kein Fehler die Anwendungen vertauscht zurücklassen. Bei unklarem Ausgang (etwa
      // Zeitüberschreitung nach COMMIT) zählt der Stand der Datenbank: Ist übernommen, bleibt alles, wie es ist; lässt
      // er sich nicht lesen, wird NICHTS zurückgestellt (die Sperre bleibt, bis sie nach einer Stunde abläuft).
      let state: 'adopted' | 'open' | 'unknown';
      try {
        const row = await this.prisma.instanceRestore.findUnique({ where: { id: restoreId }, select: { status: true } });
        state = row?.status === 'adopted' ? 'adopted' : 'open';
      } catch {
        state = 'unknown';
      }
      if (state === 'adopted') {
        // Übernommen, aber nicht lesbar: nichts zurückstellen (die Anwendungen tragen schon die neue Adresse).
        const done = await this.prisma.instanceRestore.findUnique({ where: { id: restoreId } }).catch(() => null);
        if (done === null) throw new AdoptStateUnclearError();
        return viewOf(done);
      }
      if (state === 'unknown') {
        await unclear();
        this.logger.error(`Übernahme ${restoreId}: Ausgang unklar, nichts zurückgestellt.`);
        throw new AdoptStateUnclearError();
      }
      // Gelingt der Rückweg nicht, bleibt die Sperre stehen (läuft nach einer Stunde ab) und der Fall ist im Audit-Log.
      if (!(await this.undoSwap(swap, keep))) {
        await unclear();
        throw new AdoptUndoFailedError();
      }
      await release();
      if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2002') {
        throw new SubdomainTakenError(restore.newSubdomain);
      }
      throw exception;
    }

    const done = await this.prisma.instanceRestore.findUnique({ where: { id: restoreId } });
    if (done === null) throw new RestoreNotFoundError();
    return viewOf(done);
  }

  // --------------------------------------------------------------------------
  // Hintergrundlauf
  // --------------------------------------------------------------------------

  /** Die `ORGANISATION_*`-Werte der alten Umgebung (Instanz-Vertrag 2); `null`, wenn es sie nicht gibt. */
  private organisationOf(environmentEncrypted: string | null): { token: string; signingKey: string; noticeUrl: string } | null {
    if (environmentEncrypted === null) return null;
    try {
      const env = JSON.parse(this.crypto.decrypt(environmentEncrypted)) as Record<string, unknown>;
      const { ORGANISATION_TOKEN: token, ORGANISATION_SIGNING_KEY: signingKey, ORGANISATION_NOTIFY_URL: noticeUrl } = env;
      return typeof token === 'string' && typeof signingKey === 'string' && typeof noticeUrl === 'string' ? { token, signingKey, noticeUrl } : null;
    } catch {
      return null;
    }
  }

  private tokensOf(instance: {
    metricsTokenEncrypted: string | null;
    setupTokenEncrypted: string | null;
  }): { metricsToken: string; setupToken: string } {
    try {
      if (instance.metricsTokenEncrypted === null || instance.setupTokenEncrypted === null) {
        throw new Error('fehlt');
      }
      return {
        metricsToken: this.crypto.decrypt(instance.metricsTokenEncrypted),
        setupToken: this.crypto.decrypt(instance.setupTokenEncrypted),
      };
    } catch {
      throw new RestoreTokensMissingError();
    }
  }

  private async carryOut(
    restoreId: string,
    newSubdomain: string,
    objectKey: string,
    sha256: string,
    uploadsSha256: string | null,
    ageIdentity: string,
    secrets: { metricsToken: string; setupToken: string },
    provider: string,
    appSlug: string,
    /** Die Instanz, die ersetzt wird: bei `keepAddress` trägt die neue Anwendung schon deren Adresse in ihrer Umgebung. */
    original: { subdomain: string; version: string | null; keepAddress: boolean; organisation: { token: string; signingKey: string; noticeUrl: string } | null },
  ): Promise<void> {
    const contract = this.instanceContract.contract(appSlug);
    const host = instanceHost(contract, newSubdomain);
    const declaration = this.manifest.app(appSlug)?.provisioning.backup ?? null;
    try {
      if (declaration === null) throw new BackupNotDeclaredError();
      // Die Umgebung kennt schon die Adresse, unter der die Anwendung nach der Übernahme erreichbar ist; nur die Domäne
      // ist bis dahin die Zwischenadresse.
      const environment = buildInstanceEnvironment({
        host: original.keepAddress ? instanceHost(contract, original.subdomain) : host,
        subdomain: original.keepAddress ? original.subdomain : newSubdomain,
        smtp: this.instanceContract.instanceSmtp(),
        secrets,
        templates: this.instanceContract.instanceEnvTemplates(appSlug),
        // Instanz-Vertrag 2: dieselben Zugangswerte wie die alte Anwendung, sonst erreichte die Verwaltung die Instanz nach der Übernahme nicht mehr.
        ...(original.organisation === null ? {} : { organisation: original.organisation }),
      });

      // Die Umgebung der neuen Anwendung liegt verschlüsselt an der Wiederherstellung
      // und geht bei der Übernahme an die Instanz-Zeile über.
      await this.prisma.instanceRestore.update({
        where: { id: restoreId },
        data: { environmentEncrypted: this.crypto.encrypt(JSON.stringify(environment)) },
      });

      // NUR `create` — keine neue Instanz-Zeile, kein Löschen, kein Überschreiben.
      const created = await this.provisioners.get(provider).create(
        {
          name: `${contract.instancePrefix}-${newSubdomain}`,
          host,
          environment,
          source: this.instanceContract.source(appSlug),
          version: original.version,
        },
        {
          onProgress: (text) => this.setMessage(restoreId, text),
          onCreated: async (ref) => {
            await this.prisma.instanceRestore.update({
              where: { id: restoreId },
              data: { providerRef: ref },
            });
          },
        },
      );

      await this.prisma.instanceRestore.update({
        where: { id: restoreId },
        data: {
          status: 'restoring',
          providerRef: created.ref,
          message: 'Die Daten werden eingespielt …',
        },
      });

      const target = agentInstanceFor(declaration, {
        subdomain: newSubdomain,
        providerRef: created.ref,
      });
      if (target === null) throw new BackupPlanIncompleteError();
      const jobId = await this.startAgentJob(objectKey, sha256, uploadsSha256, ageIdentity, target);
      const job = await this.pollJob(jobId, ageIdentity);
      if (job.status !== 'succeeded') {
        const detail = typeof job.message === 'string' ? `: ${job.message}` : '.';
        throw new Error(`Der Sicherungs-Agent meldet einen Fehler beim Einspielen${detail}`);
      }

      await this.setMessage(restoreId, 'Warte auf Gesundheitsprüfung …');
      if (!(await this.waitOnHealth(host, contract.healthPath))) {
        throw new Error(
          `Die Daten sind eingespielt, aber https://${host}${contract.healthPath} antwortet nicht. ` +
            'Bitte beim Anbieter nachsehen',
        );
      }
      await this.prisma.instanceRestore.update({
        where: { id: restoreId },
        data: {
          status: 'ready',
          message:
            'Wiederhergestellt. Die alte Instanz läuft unverändert weiter und wartet auf die Übernahme.' +
            (job.result?.note ? ` Hinweis: ${scrub(job.result.note, [ageIdentity]).slice(0, 200)}` : ''),
        },
      });
    } catch (exception) {
      const raw =
        exception instanceof ProvisioningFailedError || exception instanceof Error
          ? exception.message
          : String(exception);
      await this.fail(restoreId, raw, [ageIdentity, secrets.metricsToken, secrets.setupToken]);
    }
  }

  /**
   * Hängt die Adresse um: alte Domain umbenennen, neue Anwendung unter die Original-Domain und neu ausrollen, dann
   * Gesundheitsprüfung. Scheitert ein Schritt, kommt die alte Anwendung unter ihre Domain zurück und läuft wieder; die
   * wiederhergestellte wird dafür gestoppt (zwei Anwendungen unter einer Domain gibt es nie). Gelöscht wird nichts.
   */
  private async swapAddress(a: Swap): Promise<void> {
    const provisioner = this.provisioners.get(a.provider);
    try {
      if (a.oldRef !== null) await provisioner.setDomain(a.oldRef, a.renamedHost);
      await provisioner.setDomain(a.newRef, a.originalHost);
      await provisioner.deploy(a.newRef, a.version);
      if (!(await this.waitOnHealth(a.originalHost, a.healthPath))) {
        throw new Error(`https://${a.originalHost}${a.healthPath} antwortet nach dem Umhängen nicht`);
      }
    } catch (exception) {
      this.logger.error(`Übernahme: Adresse nicht umgehängt: ${scrub(exception instanceof Error ? exception.message : String(exception))}`);
      throw new AdoptSwapFailedError(await this.undoSwap(a));
    }
  }

  /** Neue Anwendung stoppen und auf die Zwischenadresse, alte zurück auf ihre Domain und starten, wenn sie lief. */
  private async undoSwap(a: Swap, keep = true): Promise<boolean> {
    const provisioner = this.provisioners.get(a.provider);
    let restored = true;
    // Jeder Schritt einzeln: Das Starten der alten Anwendung hängt nicht am Domain-Tausch.
    const attempt = async (step: () => Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (undoing) {
        restored = false;
        this.logger.error(`Übernahme: alte Anwendung nicht zurückgestellt: ${scrub(undoing instanceof Error ? undoing.message : String(undoing))}`);
      }
    };
    if (keep) {
      await attempt(() => provisioner.stop(a.newRef));
      await attempt(() => provisioner.setDomain(a.newRef, a.interimHost));
      if (a.oldRef !== null) {
        const oldRef = a.oldRef;
        await attempt(() => provisioner.setDomain(oldRef, a.originalHost));
      }
    }
    if (a.oldRef !== null && a.wasActive) {
      const oldRef = a.oldRef;
      await attempt(() => provisioner.start(oldRef));
    }
    return restored;
  }

  private async startAgentJob(
    objectKey: string,
    sha256: string,
    uploadsSha256: string | null,
    ageIdentity: string,
    target: AgentInstance,
  ): Promise<string> {
    // Die bei der Sicherung gemeldete Prüfsumme geht mit: Der Agent prüft sie vor dem Entschlüsseln
    // gegen den Speicher, damit dessen Meta-Datei allein nichts beweist; ebenso die der Uploads (falls bekannt;
    // sonst spielt der Agent die Uploads nicht ein und meldet das im Ergebnis).
    const { jobId } = await this.agent.startJob({
      kind: 'restore',
      objectKey,
      sha256,
      ...(uploadsSha256 !== null ? { uploadsSha256 } : {}),
      ageIdentity,
      target,
    });
    return jobId;
  }

  private async pollJob(jobId: string, ageIdentity: string): Promise<AgentJob> {
    let failures = 0;
    for (let attempt = 0; attempt < RESTORE_POLL_MAX_ATTEMPTS; attempt += 1) {
      try {
        const job = await this.agent.getJob(jobId);
        failures = 0;
        if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'deferred') {
          return { ...job, message: job.message ? scrub(job.message, [ageIdentity]).slice(0, 300) : undefined };
        }
      } catch (exception) {
        failures += 1;
        if (failures >= RESTORE_POLL_MAX_FAILURES) {
          throw exception instanceof BackupAgentUnavailableError
            ? exception
            : new Error('Der Sicherungs-Agent lässt sich nicht mehr abfragen');
        }
      }
      await this.wait(RESTORE_POLL_INTERVAL_MS);
    }
    throw new Error('Der Sicherungs-Agent meldet nach einer Stunde noch kein Ergebnis');
  }

  private async waitOnHealth(host: string, path: string): Promise<boolean> {
    const attempts = Math.ceil((HEALTH_TIMEOUT_S * 1000) / HEALTH_INTERVAL_MS);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await this.checkHealth(host, path)) return true;
      await this.wait(HEALTH_INTERVAL_MS);
    }
    return false;
  }

  private async setMessage(restoreId: string, text: string): Promise<void> {
    await this.prisma.instanceRestore.update({ where: { id: restoreId }, data: { message: text } });
  }

  /** Scheitern ist SICHTBAR: Zeile `failed` mit Klartext (ohne Geheimnisse) und Audit. */
  private async fail(restoreId: string, raw: string, secrets: string[]): Promise<void> {
    const text = `Fehlgeschlagen: ${scrub(raw, secrets).slice(0, 400)}. Es wurde nichts gelöscht.`;
    this.logger.error(`Wiederherstellung ${restoreId}: ${text}`);
    await this.prisma.instanceRestore.update({
      where: { id: restoreId },
      data: { status: 'failed', message: text },
    });
    await this.audit.log({
      userId: null,
      actor: 'instanz-wiederherstellung',
      action: AUDIT_ACTION.instanceProvisioningError,
      objectType: 'InstanceRestore',
      objectId: restoreId,
      afterValue: { message: text },
    });
  }
}
