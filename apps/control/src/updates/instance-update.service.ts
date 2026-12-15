import { randomBytes } from 'crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { scrub } from '../backup-settings/backup-agent.client';
import type { InquirySource } from '../common/inquiry-source';
import { CryptoService } from '../crypto/crypto.service';
import { OrganisationSyncService } from '../organisation/organisation-sync.service';
import { InstanceBackupService } from '../instances/instance-backup.service';
import { InstanceContractService, instanceHost } from '../instances/instance-contract.service';
import { InstanceNotFoundError, InstanceStatusMismatchError } from '../instances/instance.errors';
import { HEALTH_CHECK, HEALTH_INTERVAL_MS, type HealthCheck } from '../instances/instance-provisioning.service';
import { ADOPT_STALE_MS, HEALTH_TIMEOUT_S, UPDATE_STALE_MS } from '../instances/instance.rules';
import { PrismaService } from '../prisma/prisma.service';
import { WAIT, type Wait } from '../provisioning/provisioner';
import { ProvisionerRegistry } from '../provisioning/provisioner-registry';
import { NoVersionKnownError, UpdateFailedUnconfirmedError, UpdateNotNeededError, UpdateRunningError } from './instance-update.errors';
import { updateAvailable } from './release-source';

/** Abfrage der Sicherung vor dem Update: alle 5 s, höchstens eine halbe Stunde. */
export const UPDATE_POLL_INTERVAL_MS = 5_000;
export const UPDATE_BACKUP_MAX_ATTEMPTS = 360;
/** So viele Abfragen in Folge dürfen scheitern, bevor die Sicherung als gescheitert gilt. */
export const UPDATE_POLL_MAX_FAILURES = 12;
interface Actor {
  userId: string | null;
  name: string;
}

/** Was ein begonnenes Update braucht; wird beim Beginn aus der Instanz gelesen. */
export interface UpdateRun {
  id: string;
  /** Stempel der Sperre aus `begin()`: Ende und Fehlerpfad ändern nur die EIGENE Sperre. */
  startedAt: Date;
  subdomain: string;
  ref: string;
  provider: string;
  host: string;
  healthPath: string;
  previous: string | null;
  target: string;
  actor: Actor;
  source: InquirySource;
}

/**
 * Instanz-Updater: eine Instanz auf die neueste Version (Git-Tag) der App bringen.
 *
 * ABLAUF: Sperre (bedingtes Update `updateState = running`; ein zweiter Aufruf bekommt 409) → Sicherung über den
 * Agent, fertig BEVOR etwas geändert wird (scheitert sie, bleibt alles, wie es war) → `deploy(neuer Tag)` →
 * Gesundheitsprüfung → Erfolg: `deployedVersion` gesetzt. Scheitert Ausrollen oder Gesundheitsprüfung: `deploy(alter
 * Stand)`, `updateState = failed` und die Aufgabe „Update fehlgeschlagen" mit Verweis auf die Sicherung vor dem Update.
 *
 * NUR `active`-Instanzen. NICHTS WIRD GELÖSCHT: der Anbieter bekommt nur `deploy` (R1).
 */
@Injectable()
export class InstanceUpdateService {
  private readonly logger = new Logger(InstanceUpdateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly provisioners: ProvisionerRegistry,
    private readonly backups: InstanceBackupService,
    private readonly instanceContract: InstanceContractService,
    @Inject(WAIT) private readonly wait: Wait,
    @Inject(HEALTH_CHECK) private readonly checkHealth: HealthCheck,
    /** Beides nur für das Nachrüsten der `ORGANISATION_*`-Variablen; ohne sie (Prüfläufe) entfällt es. */
    @Optional() private readonly crypto?: CryptoService,
    @Optional() private readonly organisation?: OrganisationSyncService,
  ) {}

  /** Von Hand: Sperre setzen und im Hintergrund weitermachen. Die Antwort kommt, sobald die Sperre steht. */
  async start(subscriptionId: string, actor: Actor, source: InquirySource, acknowledgeFailure = false): Promise<{ state: 'running'; version: string }> {
    const run = await this.begin(subscriptionId, actor, source, acknowledgeFailure);
    void this.execute(run).catch((exception: unknown) =>
      this.logger.error(`Update von ${run.subdomain} abgebrochen: ${exception instanceof Error ? exception.message : String(exception)}`),
    );
    return { state: 'running', version: run.target };
  }

  /** Für die Automatik: Sperre setzen und bis zum Ende warten. */
  async runNow(subscriptionId: string, actor: Actor): Promise<'success' | 'failed'> {
    return this.execute(await this.begin(subscriptionId, actor, { ip: null, userAgent: null }));
  }

  private async begin(subscriptionId: string, actor: Actor, source: InquirySource, acknowledgeFailure = false): Promise<UpdateRun> {
    const row = await this.prisma.instance.findUnique({
      where: { subscriptionId },
      select: {
        id: true,
        subdomain: true,
        status: true,
        deletedAt: true,
        provider: true,
        providerRef: true,
        deployedVersion: true,
        updateState: true,
        subscription: { select: { app: { select: { slug: true, latestVersion: true } } } },
      },
    });
    if (row === null || row.deletedAt !== null) throw new InstanceNotFoundError();
    if (row.status !== 'active' || row.providerRef === null) throw new InstanceStatusMismatchError(row.status, 'active');
    const target = row.subscription.app.latestVersion;
    if (target === null) throw new NoVersionKnownError();
    if (!updateAvailable(row.deployedVersion, target)) throw new UpdateNotNeededError();
    // Nach einem Fehlschlag nur mit ausdrücklicher Bestätigung (die Automatik bestätigt nie).
    if (row.updateState === 'failed' && !acknowledgeFailure) throw new UpdateFailedUnconfirmedError();

    // DIE SPERRE IST EIN BEDINGTES UPDATE: zwei gleichzeitige Aufrufe gewinnen nie beide.
    const startedAt = new Date();
    const claimed = await this.prisma.instance.updateMany({
      where: {
        id: row.id,
        status: 'active',
        deletedAt: null,
        providerRef: row.providerRef,
        AND: [
          { OR: [{ updateState: { not: 'running' } }, { updateStartedAt: { lt: new Date(Date.now() - UPDATE_STALE_MS) } }] },
          // Eine laufende Übernahme einer Wiederherstellung sperrt das Update (und umgekehrt).
          { OR: [{ adoptingSince: null }, { adoptingSince: { lt: new Date(Date.now() - ADOPT_STALE_MS) } }] },
        ],
      },
      data: { updateState: 'running', updateStartedAt: startedAt, updateMessage: 'Sicherung wird erstellt …' },
    });
    if (claimed.count !== 1) throw new UpdateRunningError();

    const contract = this.instanceContract.contract(row.subscription.app.slug);
    const run: UpdateRun = {
      id: row.id,
      startedAt,
      subdomain: row.subdomain,
      ref: row.providerRef,
      provider: row.provider,
      host: instanceHost(contract, row.subdomain),
      healthPath: contract.healthPath,
      previous: row.deployedVersion,
      target,
      actor,
      source,
    };
    // Scheitert das Protokoll, darf die Sperre nicht 2 Stunden stehen bleiben.
    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.instanceUpdateStarted,
      objectType: 'Instance',
      objectId: row.id,
      beforeValue: { deployedVersion: row.deployedVersion },
      afterValue: { subdomain: row.subdomain, targetVersion: target },
      ip: source.ip,
      userAgent: source.userAgent,
    }).catch(async (exception: unknown) => {
      await this.prisma.instance
        .updateMany({ where: { id: row.id, updateStartedAt: startedAt }, data: { updateState: 'idle', updateMessage: null, updateStartedAt: null } })
        .catch(() => undefined); // Der Originalfehler zählt; die Sperre läuft sonst nach 2 Stunden von selbst ab.
      throw exception;
    });
    return run;
  }

  /** Der lange Teil. Wirft nie: jedes Scheitern wird an der Instanz sichtbar (`updateState = failed`). */
  async execute(run: UpdateRun): Promise<'success' | 'failed'> {
    try {
      let backupRef: string;
      try {
        backupRef = await this.backupFirst(run);
      } catch (exception) {
        return await this.fail(run, null, `Die Sicherung vor dem Update ist gescheitert (${reasonOf(exception)}). Die Instanz wurde nicht verändert.`, false);
      }

      // Wurde die Instanz inzwischen archiviert, pausiert oder gestoppt, darf das Ausrollen sie nicht wieder starten.
      if (!(await this.stillActive(run))) {
        return await this.fail(run, backupRef, 'Die Instanz ist inzwischen nicht mehr aktiv (archiviert, pausiert oder gestoppt). Das Update wurde abgebrochen, ohne den Anbieter anzufassen.', false);
      }

      const provisioner = this.provisioners.get(run.provider);
      let equipped = false;
      try {
        equipped = await this.equipOrganisation(run);
        await this.report(run, 'Neue Version wird ausgerollt …');
        await provisioner.deploy(run.ref, run.target, { onProgress: (text) => this.report(run, text) });
        await this.report(run, 'Warte auf Gesundheitsprüfung …');
        if (!(await this.waitOnHealth(run))) {
          throw new Error(`https://${run.host}${run.healthPath} antwortet nach dem Update nicht`);
        }
      } catch (exception) {
        const rolledBack = await this.rollBack(run);
        const old = run.previous ?? 'dem Standard-Branch';
        return await this.fail(
          run,
          backupRef,
          `Update auf ${run.target} fehlgeschlagen: ${reasonOf(exception)}. ` +
            (rolledBack
              ? `Die Instanz läuft wieder auf ${old}. `
              : `Der Rückweg auf ${old} ist NICHT gelungen; bitte beim Anbieter nachsehen. `) +
            `Sicherung vor dem Update: ${backupRef}. Hat die neue Version die Datenbank schon umgebaut, ` +
            'spiele diese Sicherung über „Auf Sicherung zurücksetzen" ein.',
          rolledBack,
        );
      }

      const finished = await this.prisma.instance.updateMany({
        where: { id: run.id, updateState: 'running', updateStartedAt: run.startedAt },
        data: { deployedVersion: run.target, updateState: 'idle', updateMessage: null, updateStartedAt: null },
      });
      if (finished.count !== 1) {
        // Die Sperre gehört nicht mehr uns (übernommen oder zurückgesetzt): kein Erfolg melden, den niemand festgehalten hat.
        this.logger.error(`Update von ${run.subdomain}: Sperre inzwischen fremd, Erfolg nicht festgehalten.`);
        // Die fremde Sperre bleibt unberührt; nur der Nachweis, dass der neue Tag ausgerollt war, steht im Audit-Log.
        await this.audit
          .log({
            userId: run.actor.userId,
            actor: run.actor.name,
            action: AUDIT_ACTION.instanceUpdateUnclear,
            objectType: 'Instance',
            objectId: run.id,
            beforeValue: { deployedVersion: run.previous },
            afterValue: { subdomain: run.subdomain, targetVersion: run.target },
            ip: run.source.ip,
            userAgent: run.source.userAgent,
          })
          .catch(() => undefined);
        return 'failed';
      }
      // Die Altinstanz hat jetzt Token und Schlüssel und läuft auf einer Version mit Vertrag 2: nur beim ERSTEN Ausstatten
      // bekommt sie den Startstand, auf demselben Weg wie eine frische Instanz (Abgleich mit Merge und If-Match). Jedes
      // weitere Update schreibt nichts erneut.
      if (equipped && (await this.needsInitialState(run.id))) await this.organisation?.deliverInitial(run.id).catch((e: unknown) => this.logger.error(`Update von ${run.subdomain}: Startstand nicht übergeben: ${reasonOf(e)}`));
      // Das Update ist gelungen und festgehalten; ein Fehler im Protokoll macht daraus keinen Fehlschlag.
      await this.audit
        .log({
          userId: run.actor.userId,
          actor: run.actor.name,
          action: AUDIT_ACTION.instanceUpdateSuccess,
          objectType: 'Instance',
          objectId: run.id,
          beforeValue: { deployedVersion: run.previous },
          afterValue: { subdomain: run.subdomain, deployedVersion: run.target, backup: backupRef },
          ip: run.source.ip,
          userAgent: run.source.userAgent,
        })
        .catch((exception: unknown) => this.logger.error(`Update von ${run.subdomain}: Protokoll nicht geschrieben: ${reasonOf(exception)}`));
      return 'success';
    } catch (exception) {
      // Unerwartet (z. B. Datenbank weg): die Sperre darf nicht hängen bleiben.
      this.logger.error(`Update von ${run.subdomain}: ${reasonOf(exception)}`);
      await this.prisma.instance
        .updateMany({
          where: { id: run.id, updateState: 'running', updateStartedAt: run.startedAt },
          data: { updateState: 'failed', updateMessage: `Update auf ${run.target} unterbrochen: ${reasonOf(exception)}` },
        })
        .catch(() => undefined);
      return 'failed';
    }
  }

  /**
   * Eine Instanz einer App mit Vertrag 2 (Prüfung bestanden) bekommt die `ORGANISATION_*`-Variablen VOR dem Ausrollen beim
   * Anbieter gesetzt: bei jedem Update, auch wenn sie schon in der Datenbank stehen (idempotent; so heilt ein früher
   * gescheitertes Setzen von selbst). Fehlen sie, werden sie erzeugt und zuerst verschlüsselt abgelegt, damit ein Abbruch
   * danach nichts verliert und der nächste Versuch dieselben Werte nimmt. Gibt zurück, ob die Instanz dazugehört.
   */
  private async equipOrganisation(run: UpdateRun): Promise<boolean> {
    if (this.crypto === undefined) return false;
    const row = await this.prisma.instance.findUnique({
      where: { id: run.id },
      select: { environmentEncrypted: true, subscription: { select: { app: { select: { slug: true, contractCheckPassed: true } } } } },
    });
    if (row === null || row.environmentEncrypted === null || row.subscription.app.contractCheckPassed !== true) return false;
    if (this.instanceContract.organisationPath(row.subscription.app.slug) === null) return false;
    const environment = JSON.parse(this.crypto.decrypt(row.environmentEncrypted)) as Record<string, string>;
    const variables = {
      ORGANISATION_TOKEN: environment['ORGANISATION_TOKEN'] || randomBytes(32).toString('hex'),
      ORGANISATION_SIGNING_KEY: environment['ORGANISATION_SIGNING_KEY'] || randomBytes(32).toString('hex'),
      ORGANISATION_NOTIFY_URL: this.instanceContract.noticeUrl(run.id),
    };
    if (Object.entries(variables).some(([key, value]) => environment[key] !== value)) {
      await this.prisma.instance.update({ where: { id: run.id }, data: { environmentEncrypted: this.crypto.encrypt(JSON.stringify({ ...environment, ...variables })) } });
    }
    await this.provisioners.get(run.provider).setEnvironment(run.ref, variables);
    return true;
  }

  /** Hat die Instanz den Startstand noch nicht bekommen (nie abgeglichen und nichts vorgemerkt)? Heilt auch ein früheres Scheitern. */
  private async needsInitialState(instanceId: string): Promise<boolean> {
    const sync = await this.prisma.organisationSync.findUnique({ where: { instanceId }, select: { lastSent: true, pushPending: true } });
    return sync === null || (sync.lastSent === null && !sync.pushPending);
  }

  /** Sicherung auslösen und abwarten. Gibt den Verweis darauf zurück (Objektschlüssel, sonst die Auftragskennung). */
  private async backupFirst(run: UpdateRun): Promise<string> {
    const { jobId } = await this.backups.trigger(run.id, run.actor, run.source);
    let failures = 0;
    for (let attempt = 0; attempt < UPDATE_BACKUP_MAX_ATTEMPTS; attempt += 1) {
      try {
        const job = await this.backups.job(run.id, jobId);
        failures = 0;
        if (job.status === 'succeeded') return job.result?.objectKey ?? `Auftrag ${jobId}`;
        if (job.status === 'failed' || job.status === 'deferred') {
          throw new SaveFailed(job.message ?? 'der Sicherungs-Agent meldet einen Fehler');
        }
      } catch (exception) {
        if (exception instanceof SaveFailed) throw exception;
        failures += 1;
        if (failures >= UPDATE_POLL_MAX_FAILURES) throw exception;
      }
      await this.wait(UPDATE_POLL_INTERVAL_MS);
    }
    throw new Error('der Sicherungs-Agent meldet nach einer halben Stunde noch kein Ergebnis');
  }

  /** `deploy(alter Stand)` plus Gesundheitsprüfung; `true`, wenn die Instanz danach antwortet. */
  private async rollBack(run: UpdateRun): Promise<boolean> {
    try {
      if (!(await this.stillActive(run))) throw new Error('die Instanz ist nicht mehr aktiv; der Anbieter wird nicht angefasst');
      await this.report(run, 'Update fehlgeschlagen — der alte Stand wird wieder ausgerollt …');
      await this.provisioners.get(run.provider).deploy(run.ref, run.previous);
      return await this.waitOnHealth(run);
    } catch (exception) {
      this.logger.error(`Rückweg von ${run.subdomain} gescheitert: ${reasonOf(exception)}`);
      return false;
    }
  }

  private async fail(run: UpdateRun, backupRef: string | null, text: string, rolledBack: boolean): Promise<'failed'> {
    const message = scrub(text).slice(0, 900);
    await this.prisma.instance.updateMany({
      where: { id: run.id, updateState: 'running', updateStartedAt: run.startedAt },
      data: { updateState: 'failed', updateMessage: message },
    });
    await this.audit.log({
      userId: run.actor.userId,
      actor: run.actor.name,
      action: AUDIT_ACTION.instanceUpdateFailure,
      objectType: 'Instance',
      objectId: run.id,
      beforeValue: { deployedVersion: run.previous },
      afterValue: { subdomain: run.subdomain, targetVersion: run.target, backup: backupRef, rolledBack, message },
      ip: run.source.ip,
      userAgent: run.source.userAgent,
    });
    return 'failed';
  }

  /** Ist die Instanz noch aktiv und die Sperre noch unsere? Sonst fasst das Update den Anbieter nicht mehr an. */
  private async stillActive(run: UpdateRun): Promise<boolean> {
    return (await this.prisma.instance.count({ where: { id: run.id, status: 'active', updateStartedAt: run.startedAt } })) === 1;
  }

  /** Zwischenstand für die Oberfläche; ein Fehler hier bricht das Update nicht ab. */
  private async report(run: UpdateRun, text: string): Promise<void> {
    await this.prisma.instance
      .updateMany({ where: { id: run.id, updateState: 'running', updateStartedAt: run.startedAt }, data: { updateMessage: text } })
      .catch(() => undefined);
  }

  private async waitOnHealth(run: UpdateRun): Promise<boolean> {
    const attempts = Math.ceil((HEALTH_TIMEOUT_S * 1000) / HEALTH_INTERVAL_MS);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await this.checkHealth(run.host, run.healthPath)) return true;
      await this.wait(HEALTH_INTERVAL_MS);
    }
    return false;
  }
}

/** Der Auftrag selbst ist gescheitert — im Unterschied zu einer Abfrage, die nur nicht durchkam. */
class SaveFailed extends Error {}

function reasonOf(exception: unknown): string {
  return scrub(exception instanceof Error ? exception.message : String(exception)).slice(0, 300);
}
