import { Inject, Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { isContactEmailConflict } from './organisation.errors';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import {
  differingPaths,
  documentFromFlat,
  flatFromDocument,
  maskIban,
  mergeFlat,
  normalizeIban,
  rawIban,
  today,
  toDate,
  validateOrganisation,
  ORGANISATION_FIELDS,
  unitOf,
  type Flat,
  type MergeConflict,
  type OrganisationDocument,
} from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { dayReadable } from '../common/calendar';
import { CryptoService } from '../crypto/crypto.service';
import { blindIndex } from '../crypto/field-crypto';
import { InstanceContractService, instanceHost } from '../instances/instance-contract.service';
import { IssuerConfigService } from '../invoices/document/issuer.config';
import { mandateText } from './mandate-text';
import { writeSystemNote } from '../notes/system-note';
import { PrismaService } from '../prisma/prisma.service';
import { VaultService } from '../vault/vault.service';
import { ContactEmailService } from './contact-email.service';
import { companyChanges, companyFlat } from './organisation-mapper';
import { ORGANISATION_HTTP, type OrganisationHttp } from './organisation-http';
import { parseSignature, SIGNATURE_TOLERANCE_MS, verifySignature } from './organisation-signature';

/** Wiederholung nach 1 Minute, 10 Minuten, 1 Stunde, danach stündlich. */
const RETRY_DELAYS_MS = [60_000, 600_000, 3_600_000];
export const retryDelay = (attempts: number): number =>
  RETRY_DELAYS_MS[Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1];

/** So weit darf `meta.changedAt` einer Instanz der Uhr der Verwaltung vorausgehen; mehr gilt als falsche Uhr. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Fingerabdruck der vollen IBAN (HMAC): verglichen wird er, nicht die Maske, denn zwei Konten können dieselben letzten vier Ziffern haben. */
const ibanFingerprint = (iban: string | null): string | null => (iban === null ? null : blindIndex(normalizeIban(iban), 'Organisation.iban'));

/** Werte aus der Instanz gehören nur gekürzt und ohne Steuerzeichen in eine Notiz. */
const plain = (value: string | null): string => (value ?? '—').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 200);

/** Ab dieser Zeit ohne Abgleich erscheint der Hinweis unter „Heute". */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Instanzen, die Änderungen bekommen: laufende und pausierte. Im Aufbau gibt es den Datensatz einmal beim Start. */
const LIVE = ['active', 'paused'] as const;

export type SyncFailure =
  | 'timeout'
  | 'unreachable'
  | 'rejected'
  | 'unexpected_response'
  | 'invalid_schema'
  | 'changed_meanwhile'
  | 'missing_etag'
  | 'no_credentials'
  | 'missing_contact_email'
  | 'internal_error';

export type SyncOutcome = 'ok' | 'skipped' | SyncFailure;

const TARGET = {
  id: true,
  subdomain: true,
  status: true,
  deletedAt: true,
  environmentEncrypted: true,
  subscription: { select: { companyId: true, app: { select: { slug: true, name: true, contractCheckPassed: true } } } },
} as const;

type Target = NonNullable<Awaited<ReturnType<OrganisationSyncService['loadTarget']>>>;

/**
 * DIE DREHSCHEIBE FÜR DIE ORGANISATIONSDATEN (Instanz-Vertrag 2).
 *
 * SaaS-Instant ist die Drehscheibe: Was die Kundin in einer App eingibt, gilt. Eine Instanz meldet eine Änderung mit
 * einem signierten Hinweis ohne Daten; danach holt die Verwaltung selbst per `GET`. Ein Abgleich holt IMMER zuerst und
 * schreibt erst dann (`PUT`), wenn der Stand der Instanz vom zusammengeführten abweicht — so überschreibt kein
 * Schreiben eine Änderung, von der die Verwaltung noch nichts weiß, und die Quelle bekommt nichts zurückgeschrieben,
 * was sie ohnehin hat.
 *
 * Abgeglichen wird gegen den je Instanz zuletzt bekannten Stand (`OrganisationSync.lastSent`) auf Feldebene; bei einer
 * Änderung desselben Felds an zwei Stellen gewinnt die spätere, die überschriebene steht im Verlauf.
 *
 * Nur für Apps, deren Manifest `provisioning.contract: 2` erklärt UND deren „Vertrag prüfen"-Probe bestanden ist;
 * alle anderen Apps bleiben unberührt. Bei gesperrtem Tresor wird nur vermerkt (Spalten ohne Kundendaten) und nach dem
 * Entsperren abgearbeitet.
 */
@Injectable()
export class OrganisationSyncService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrganisationSyncService.name);
  /** Instanzen, die gerade abgeglichen werden (ein Abgleich je Instanz zur Zeit, in diesem Prozess). */
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService,
    private readonly instanceContract: InstanceContractService,
    private readonly contactEmail: ContactEmailService,
    @Inject(ORGANISATION_HTTP) private readonly http: OrganisationHttp,
    @Optional() private readonly vault?: VaultService,
    @Optional() private readonly issuer?: IssuerConfigService,
  ) {}

  onApplicationBootstrap(): void {
    this.vault?.onUnlocked(() => this.kick());
  }

  private enabled(): boolean {
    return this.config.get<string>('CONTROL_ORGANISATION_SYNC_ENABLED', 'ja') !== 'nein';
  }

  /** Bearbeitet Fälliges im Hintergrund; der Aufrufer wartet nicht (Tests schalten das ab und rufen `processDue` selbst). */
  kick(): void {
    if (!this.enabled() || this.config.get<string>('CONTROL_ORGANISATION_IMMEDIATE', 'ja') === 'nein') return;
    void this.processDue().catch((error: unknown) => this.logger.error(`Abgleich der Organisationsdaten gescheitert: ${String(error)}`));
  }

  @Cron('0 * * * * *', { name: 'organisation-sync' })
  async everyMinute(): Promise<void> {
    if (this.enabled()) await this.processDue();
  }

  /** Das Netz für verlorene Meldungen: nachts wird jede Instanz geholt und verglichen. */
  @Cron('0 30 3 * * *', { name: 'organisation-nightly' })
  async nightly(): Promise<void> {
    if (!this.enabled()) return;
    const rows = await this.prisma.instance.findMany({
      where: { deletedAt: null, status: { in: [...LIVE] }, subscription: { app: { contractCheckPassed: true } } },
      select: { id: true, subscription: { select: { app: { select: { slug: true } } } } },
    });
    const ids = rows.filter((r) => this.instanceContract.organisationPath(r.subscription.app.slug) !== null).map((r) => r.id);
    await this.releaseExpired();
    await this.mark(ids, 'pull');
    await this.processDue();
  }

  /**
   * Ein abgelaufener Antrag auf eine neue Kontaktadresse: Die Instanz, die sie meldete, hält sie noch. Ihr Stand gilt als
   * bekannt, damit der Abgleich die bisherige Adresse dorthin zurückschickt (statt den Antrag jede Nacht neu zu stellen).
   */
  async releaseExpired(now = new Date()): Promise<void> {
    await this.contactEmail.releaseExpired(now);
  }

  // --- Vormerken (nur Spalten ohne Kundendaten, geht auch bei gesperrtem Tresor) -----------------------------------

  /**
   * Roh-SQL statt `upsert`: Der Zugriff über die Feldverschlüsselung liest `lastSent` mit zurück und scheiterte bei
   * gesperrtem Tresor; das Vormerken darf nie an der Sperre scheitern. `now` als UTC-Zeitpunkt ohne Zeitzonenabhängigkeit.
   */
  private async mark(instanceIds: readonly string[], flag: 'pull' | 'push', now = new Date()): Promise<void> {
    const pull = flag === 'pull';
    const at = now.toISOString();
    for (const instanceId of instanceIds) {
      await this.prisma.$executeRaw`
        INSERT INTO "OrganisationSync" ("id", "instanceId", "pullPending", "pushPending", "pendingSince", "updatedAt")
        VALUES (gen_random_uuid()::text, ${instanceId}, false, false, NULL, (${at}::timestamptz AT TIME ZONE 'UTC'))
        ON CONFLICT ("instanceId") DO NOTHING`;
      await this.prisma.$executeRaw`
        UPDATE "OrganisationSync" s SET
          "pullPending" = s."pullPending" OR ${pull},
          "pushPending" = s."pushPending" OR ${!pull},
          "nextAttemptAt" = NULL,
          "pendingSince" = COALESCE(s."pendingSince", (${at}::timestamptz AT TIME ZONE 'UTC')),
          "updatedAt" = (${at}::timestamptz AT TIME ZONE 'UTC')
        WHERE s."instanceId" = ${instanceId}`;
    }
  }

  /** Eine Instanz hat eine Änderung gemeldet: signaturgeprüft, ohne Daten. Gibt `false` bei jedem Fehler (kein Hinweis auf den Grund). */
  async noticeReceived(instanceId: string, signature: string | undefined, now = Date.now()): Promise<boolean> {
    if (this.vault !== undefined && !this.vault.isReady()) return this.noticeWhileLocked(instanceId, signature, now);
    const target = await this.loadTarget(instanceId);
    if (target === null) return false;
    const credentials = this.credentials(target);
    if (credentials === null) return false;
    const verdict = verifySignature(credentials.signingKey, instanceId, signature, now);
    if (verdict.kind !== 'ok') {
      this.logger.warn(`Meldung der Instanz ${instanceId} abgewiesen (${verdict.kind}).`);
      return false;
    }
    return this.acceptNotice(instanceId, verdict.nonce, null, now);
  }

  /**
   * BEI GESPERRTEM TRESOR geht keine Meldung verloren, und nach außen sieht jede Meldung gleich aus (immer „angenommen“;
   * ob die Kennung stimmt, verrät die Antwort nicht). Format, Zeitfenster und Instanz werden sofort geprüft; die Signatur
   * selbst erst nach dem Entsperren, vor dem nächsten Abgleich dieser Instanz (`verifyStoredNotices`): Die Zugangsdaten
   * sind erst dann lesbar. Eine gefälschte Meldung kann so höchstens einen Abgleich anstoßen (Rate: Throttle der Route).
   */
  private async noticeWhileLocked(instanceId: string, signature: string | undefined, now: number): Promise<boolean> {
    const parsed = parseSignature(signature);
    if (parsed === null || Math.abs(now - parsed.timestamp * 1000) > SIGNATURE_TOLERANCE_MS) return true;
    if ((await this.loadTarget(instanceId)) === null) return true;
    await this.acceptNotice(instanceId, parsed.nonce, signature as string, now);
    return true;
  }

  private async acceptNotice(instanceId: string, nonce: string, unverifiedSignature: string | null, now: number): Promise<boolean> {
    // Replay-Schutz: dieselbe Nonce gilt nur einmal. Ältere Einträge sind durch das Zeitfenster ohnehin wertlos.
    await this.prisma.organisationNotice.deleteMany({ where: { receivedAt: { lt: new Date(now - 60 * 60 * 1000) } } });
    try {
      await this.prisma.organisationNotice.create({ data: { instanceId, nonce, signature: unverifiedSignature } });
    } catch {
      this.logger.warn(`Meldung der Instanz ${instanceId} abgewiesen (wiederholt).`);
      return false;
    }
    await this.mark([instanceId], 'pull', new Date(now));
    this.kick();
    return true;
  }

  /** Nach dem Entsperren: die bei gesperrtem Tresor gemerkten Meldungen prüfen; was nicht stimmt, wird verworfen. */
  private async verifyStoredNotices(instanceId: string, signingKey: string): Promise<void> {
    const stored = await this.prisma.organisationNotice.findMany({ where: { instanceId, signature: { not: null } } });
    for (const notice of stored) {
      const verdict = verifySignature(signingKey, instanceId, notice.signature ?? undefined, notice.receivedAt.getTime());
      if (verdict.kind === 'ok') await this.prisma.organisationNotice.update({ where: { instanceId_nonce: { instanceId, nonce: notice.nonce } }, data: { signature: null } });
      else {
        this.logger.warn(`Gemerkte Meldung der Instanz ${instanceId} verworfen (${verdict.kind}).`);
        await this.prisma.organisationNotice.delete({ where: { instanceId_nonce: { instanceId, nonce: notice.nonce } } });
      }
    }
  }

  /** Die Organisation hat sich hier geändert (Verwaltung): alle laufenden und pausierten Instanzen bekommen sie. */
  async companyChanged(
    companyId: string,
    options: { exceptInstanceId?: string; actor?: { name: string | null; role: string } } = {},
  ): Promise<void> {
    if (options.actor !== undefined) {
      await this.prisma.company.update({
        where: { id: companyId },
        data: {
          organisationChangedAt: new Date(),
          organisationChangedByName: options.actor.name,
          organisationChangedByRole: options.actor.role,
        },
      });
    }
    const ids = (await this.eligibleInstances(companyId)).filter((id) => id !== options.exceptInstanceId);
    await this.mark(ids, 'push');
    if (ids.length > 0) this.kick();
  }

  /** Eine frische Instanz bekommt den Datensatz, bevor die Einrichtungsmail hinausgeht. Ein Versuch; sonst Wiederholung. */
  async deliverInitial(instanceId: string): Promise<void> {
    if ((await this.loadTarget(instanceId)) === null) return;
    await this.mark([instanceId], 'push');
    if (!this.enabled()) return;
    const outcome = await this.syncOne(instanceId);
    if (outcome !== 'ok') this.logger.warn(`Organisationsdaten für Instanz ${instanceId}: ${outcome}; die Wiederholung läuft über den Zeitplan.`);
  }

  // --- Abgleich ---------------------------------------------------------------------------------------------------

  async processDue(now = new Date()): Promise<number> {
    if (this.vault !== undefined && !this.vault.isReady()) return 0;
    const due = await this.prisma.organisationSync.findMany({
      where: {
        OR: [{ pullPending: true }, { pushPending: true }],
        AND: [{ OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }],
      },
      select: { instanceId: true },
      orderBy: { updatedAt: 'asc' },
      take: 100,
    });
    for (const row of due) {
      // Ein Fehler bei einer Instanz hält die übrigen nicht auf.
      await this.syncOne(row.instanceId, now).catch((error: unknown) =>
        this.logger.error(`Abgleich der Instanz ${row.instanceId} gescheitert: ${String(error)}`),
      );
    }
    return due.length;
  }

  private async eligibleInstances(companyId: string): Promise<string[]> {
    const rows = await this.prisma.instance.findMany({
      where: { deletedAt: null, status: { in: [...LIVE] }, subscription: { companyId, app: { contractCheckPassed: true } } },
      select: { id: true, subscription: { select: { app: { select: { slug: true } } } } },
    });
    return rows.filter((r) => this.instanceContract.organisationPath(r.subscription.app.slug) !== null).map((r) => r.id);
  }

  private loadTarget(instanceId: string) {
    return this.prisma.instance
      .findUnique({ where: { id: instanceId }, select: TARGET })
      .then((row) => {
        if (row === null || row.deletedAt !== null || !(LIVE as readonly string[]).includes(row.status)) return null;
        if (row.subscription.app.contractCheckPassed !== true) return null;
        const path = this.instanceContract.organisationPath(row.subscription.app.slug);
        return path === null ? null : { ...row, path };
      });
  }

  private credentials(target: { environmentEncrypted: string | null }): { token: string; signingKey: string } | null {
    if (target.environmentEncrypted === null) return null;
    try {
      const env = JSON.parse(this.crypto.decrypt(target.environmentEncrypted)) as Record<string, unknown>;
      const token = env['ORGANISATION_TOKEN'];
      const signingKey = env['ORGANISATION_SIGNING_KEY'];
      return typeof token === 'string' && typeof signingKey === 'string' ? { token, signingKey } : null;
    } catch {
      return null;
    }
  }

  private async fail(instanceId: string, kind: SyncFailure, now: Date): Promise<SyncOutcome> {
    const row = await this.prisma.organisationSync.findUnique({ where: { instanceId }, select: { attempts: true, pendingSince: true } });
    const attempts = (row?.attempts ?? 0) + 1;
    await this.prisma.organisationSync.updateMany({
      where: { instanceId },
      data: {
        attempts,
        lastError: kind,
        pullPending: true,
        pendingSince: row?.pendingSince ?? now,
        nextAttemptAt: new Date(now.getTime() + retryDelay(attempts)),
      },
    });
    this.logger.warn(`Abgleich der Organisationsdaten mit Instanz ${instanceId} gescheitert (${kind}); nächster Versuch in ${Math.round(retryDelay(attempts) / 60_000)} Min.`);
    return kind;
  }

  /** Ein Abgleich: holen, zusammenführen, übernehmen, bei Abweichung schreiben. */
  async syncOne(instanceId: string, now = new Date()): Promise<SyncOutcome> {
    if (this.running.has(instanceId) || (this.vault !== undefined && !this.vault.isReady())) return 'skipped';
    this.running.add(instanceId);
    try {
      const target = await this.loadTarget(instanceId);
      if (target === null) {
        await this.prisma.organisationSync.updateMany({ where: { instanceId }, data: { pullPending: false, pushPending: false } });
        return 'skipped';
      }
      // Scheitert etwas Unerwartetes (z. B. die Datenbank), steht der Abgleich wieder vorgemerkt da: nichts geht verloren.
      return await this.run(target, now).catch((error: unknown) => {
        this.logger.error(`Abgleich der Instanz ${instanceId}: ${String(error)}`);
        return this.fail(instanceId, 'internal_error', now);
      });
    } finally {
      this.running.delete(instanceId);
    }
  }

  /** `retried`: der Lauf wiederholt sich nach einem `412` (Instanz hat sich zwischen GET und PUT geändert) genau einmal. */
  private async run(target: Target, now: Date, retried = false): Promise<SyncOutcome> {
    const instanceId = target.id;
    const companyId = target.subscription.companyId;
    const app = target.subscription.app;
    const credentials = this.credentials(target);
    // Die Vormerkungen werden VOR dem Holen gelöscht: Meldet die Instanz währenddessen etwas Neues, bleibt es stehen. Scheitert
    // etwas danach, schreibt `fail` sie zurück.
    const sync = await this.prisma.organisationSync.upsert({
      where: { instanceId },
      create: { instanceId },
      update: { pullPending: false, pushPending: false },
    });
    if (credentials === null) return this.fail(instanceId, 'no_credentials', now);
    await this.verifyStoredNotices(instanceId, credentials.signingKey);

    const url = `https://${instanceHost(this.instanceContract.contract(app.slug), target.subdomain)}${target.path}`;
    const got = await this.http({ method: 'GET', url, token: credentials.token });
    if (!got.ok) return this.fail(instanceId, got.error, now);
    // Eine Instanz ohne Organisation antwortet mit 404: das ist ein leerer Stand, kein Fehler.
    const doc = got.status === 404 ? null : got.body;
    if (got.status !== 404) {
      if (got.status < 200 || got.status >= 300) return this.fail(instanceId, 'unexpected_response', now);
      if (validateOrganisation(doc, 'fromApp').length > 0) return this.fail(instanceId, 'invalid_schema', now);
    }
    // Einzeilige Felder: Steuerzeichen und Zeilenumbrüche werden zu Leerzeichen (nicht abgewiesen, der Abgleich soll nicht brechen).
    const theirs = singleLine(doc === null ? emptyFlat() : flatFromDocument(doc));
    let theirsAt = doc === null ? NaN : Date.parse(String((doc as OrganisationDocument).meta?.changedAt ?? ''));
    if (Number.isNaN(theirsAt)) theirsAt = 0;
    // Eine Zeit weit in der Zukunft (falsche Uhr) würde jeden Konflikt für diese Instanz entscheiden: es gilt die Zeit der Verwaltung.
    const clockSkew = theirsAt > now.getTime() + CLOCK_SKEW_MS;
    if (clockSkew) theirsAt = now.getTime();

    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    const ours = companyFlat(company as unknown as Record<string, unknown>);
    // Die IBAN wird über ihren Fingerabdruck verglichen. Die Maske (nur die letzten Ziffern) dient allein der Anzeige und
    // dem Dokument; `masks` führt den Fingerabdruck wieder auf sie zurück.
    const raw = doc === null ? null : rawIban(doc);
    const oursMask = ours['payment.iban'];
    const theirsMask = theirs['payment.iban'];
    const oursFp = ibanFingerprint(company.iban);
    const theirsFp = raw !== null ? ibanFingerprint(raw) : theirsMask === null ? null : theirsMask === oursMask ? oursFp : `mask:${theirsMask}`;
    const masks = new Map<string, string | null>([
      ...(oursFp === null ? [] : [[oursFp, oursMask] as [string, string | null]]),
      ...(raw !== null && theirsFp !== null ? [[theirsFp, maskIban(raw)] as [string, string | null]] : []),
    ]);
    ours['payment.iban'] = oursFp;
    theirs['payment.iban'] = theirsFp;
    const wire = (flat: Flat): Flat => {
      const value = flat['payment.iban'] ?? null;
      return { ...flat, 'payment.iban': value === null ? null : value.startsWith('mask:') ? value.slice(5) : (masks.get(value) ?? null) };
    };

    // Eine Instanz, die nach einem Abgleich plötzlich keinen Datensatz mehr hat (404), wird nicht als „alles geleert“ gelesen:
    // Nichts wird übernommen, die Verwaltung schreibt ihren Stand mit `If-Match: *`.
    const restoring = got.status === 404 && sync.lastSent !== null;
    const result = restoring
      ? { merged: { ...ours }, conflicts: [] as MergeConflict[], adopted: [] as string[] }
      : mergeFlat((sync.lastSent as Flat | null) ?? null, theirs, ours, theirsAt, company.organisationChangedAt?.getTime() ?? 0);

    const monthly = (await this.prisma.subscription.count({ where: { companyId, paymentInterval: 'monthly' } })) > 0;

    // Was die Verwaltung aus Gründen des Vertrags NICHT übernimmt: dann bleibt der eigene Wert stehen.
    const vetoed = new Set<string>();
    const veto = (unit: string, paths: string[]) => {
      vetoed.add(unit);
      for (const p of paths) result.merged[p] = ours[p] ?? null;
    };
    let pendingEmail = false;
    if (result.adopted.includes('contact.email')) {
      const wanted = theirs['contact.email'];
      const current = ours['contact.email'];
      if (wanted === null) veto('contact.email', ['contact.email']);
      else if (current !== null && current.toLowerCase() !== wanted.toLowerCase()) {
        // Eine neue Kontaktadresse gilt erst nach Bestätigung durch die neue Adresse. Bis dahin behält die Instanz ihre Eingabe
        // (kein Zurückschreiben); wird der Antrag abgelehnt oder läuft er ab, geht die bisherige Adresse an sie zurück.
        veto('contact.email', ['contact.email']);
        const asked = await this.contactEmail.requestChange(companyId, wanted, app.slug);
        pendingEmail = asked === 'requested' || asked === 'pending';
      } else if (current === null && (await this.contactEmail.isTaken(wanted, companyId))) veto('contact.email', ['contact.email']);
    }
    // Meldet die Instanz wieder die bisherige Adresse, ist ihr eigener offener Antrag zurückgenommen.
    if (!pendingEmail && theirs['contact.email'] !== null && ours['contact.email'] !== null && theirs['contact.email'].toLowerCase() === ours['contact.email'].toLowerCase()) {
      await this.contactEmail.withdraw(companyId, app.slug);
    }
    if (result.adopted.includes('organisation.name') && theirs['organisation.name'] === null) veto('organisation.name', ['organisation.name']);
    if (result.adopted.includes('payment.method') && theirs['payment.method'] === 'bank_transfer' && monthly) {
      veto('payment.method', ['payment.method']);
    }
    if (result.adopted.includes('payment.mandate') && raw === null && theirs['payment.iban'] !== ours['payment.iban']) {
      veto('payment.mandate', mandatePaths());
    }
    let adopted = result.adopted.filter((u) => !vetoed.has(u));
    const conflicts = result.conflicts.filter((c) => !vetoed.has(c.unit));
    // Wird mehr als die Hälfte der zuletzt gefüllten Felder auf einmal leer, ist das eine gelöschte oder zurückgesetzte Instanz,
    // keine Eingabe der Kundin (die darf Stellvertretung oder Rechnungsadresse entfernen): nicht still übernommen, die
    // Verwaltung gewinnt, es entsteht ein Konflikt (Notiz).
    const base = (sync.lastSent as Flat | null) ?? null;
    const emptiedUnits = adopted.filter((unit) => {
      const paths = ORGANISATION_FIELDS.filter((f) => unitOf(f) === unit).map((f) => f.path);
      return paths.some((p) => (base?.[p] ?? null) !== null && (theirs[p] ?? null) === null);
    });
    const emptiedCount = ORGANISATION_FIELDS.filter((f) => emptiedUnits.includes(unitOf(f)) && (base?.[f.path] ?? null) !== null && (theirs[f.path] ?? null) === null).length;
    const filledBefore = ORGANISATION_FIELDS.filter((f) => (base?.[f.path] ?? null) !== null).length;
    if (emptiedCount * 2 > filledBefore) {
      for (const unit of emptiedUnits) {
        const paths = ORGANISATION_FIELDS.filter((f) => unitOf(f) === unit).map((f) => f.path);
        for (const p of paths) result.merged[p] = ours[p] ?? null;
        conflicts.push({ unit, winner: 'hub', overwritten: Object.fromEntries(paths.map((p) => [p, theirs[p] ?? null])) });
      }
      adopted = adopted.filter((unit) => !emptiedUnits.includes(unit));
    }

    if (clockSkew) {
      await this.audit.log({
        userId: null,
        actor: `instance:${app.slug}`,
        action: AUDIT_ACTION.organisationTimeCapped,
        objectType: 'Company',
        objectId: companyId,
        afterValue: { instance: instanceId, app: app.slug },
      });
    }
    if (adopted.length > 0) {
      const by = (doc as OrganisationDocument | null)?.meta?.changedBy ?? null;
      const write = (units: string[]) =>
        this.prisma.company.update({
          where: { id: companyId },
          data: {
            ...companyChanges(wire(theirs), units, raw),
            // Der Stempel läuft nie rückwärts: eine ältere App-Änderung darf einen jüngeren Stand der Verwaltung nicht entwerten.
            organisationChangedAt: new Date(Math.max(theirsAt > 0 ? theirsAt : now.getTime(), company.organisationChangedAt?.getTime() ?? 0)),
            organisationChangedByName: by?.name ?? null,
            organisationChangedByRole: by?.role ?? null,
          },
        });
      try {
        await write(adopted);
      } catch (error) {
        // Die Adresse wurde zwischen Vorabprüfung und Schreiben anderweitig vergeben (Eindeutigkeitsindex): wie „vergeben“.
        // Die bisherige Adresse bleibt (und geht an die Instanz zurück), der Rest des Laufs geht weiter.
        if (!isContactEmailConflict(error) || !adopted.includes('contact.email')) throw error;
        veto('contact.email', ['contact.email']);
        adopted = adopted.filter((u) => u !== 'contact.email');
        if (adopted.length > 0) await write(adopted);
      }
    }
    if (adopted.length > 0) {
      await this.audit.log({
        userId: null,
        actor: `instance:${app.slug}`,
        action: AUDIT_ACTION.organisationAdopted,
        objectType: 'Company',
        objectId: companyId,
        afterValue: { instance: instanceId, app: app.slug, fields: adopted },
      });
      // Eine geänderte Zahlungsverbindung erfährt die Kontaktadresse, im Design der App, aus der sie kam.
      if (adopted.includes('payment.mandate')) await this.contactEmail.mandateChanged(companyId, app.slug, wire(theirs)['payment.iban'] ?? null);
      // Alle anderen Instanzen der Organisation bekommen die Änderung; die Quelle nur, was ihr noch fehlt (unten).
      await this.mark((await this.eligibleInstances(companyId)).filter((id) => id !== instanceId), 'push', now);
    }
    // Konflikte, die die Instanz gewonnen hat, sind jetzt übernommen und beim nächsten Versuch nicht mehr erkennbar: gleich festhalten.
    await this.recordConflicts(companyId, instanceId, app, conflicts.filter((c) => c.winner === 'instance'), wire(result.merged), now);

    // Schreiben nur bei Abweichung; ein Wert, der bis zur Bestätigung ausbleibt, gilt in der Instanz weiter wie gehabt.
    const different = differingPaths(result.merged, theirs).filter((p) => !(pendingEmail && p === 'contact.email'));
    if (different.length > 0) {
      const document = await this.buildDocument(companyId, app.slug, wire(result.merged), company);
      if (validateOrganisation(document, 'toApp').length > 0) return this.fail(instanceId, 'missing_contact_email', now);
      // Bedingtes Schreiben: nur auf den Stand, den das GET gesehen hat (ETag), bei einer Instanz ohne Datensatz mit `*`.
      const etag = got.status === 404 ? '*' : got.headers['etag'];
      // Ohne ETag wird nie geschrieben: Die Instanz verletzt den Vertrag, und ein PUT könnte eine Änderung der Kundin überschreiben.
      if (etag === undefined) return this.fail(instanceId, 'missing_etag', now);
      const put = await this.http({ method: 'PUT', url, token: credentials.token, body: document, headers: { 'If-Match': etag } });
      if (!put.ok) return this.fail(instanceId, put.error, now);
      // 412: Die Instanz hat sich seit dem GET geändert und nichts geschrieben. Einmal sofort neu (GET, Zusammenführung, PUT),
      // danach die gewöhnliche Wiederholung; kein Vertragsbruch.
      if (put.status === 412) {
        if (retried) return this.fail(instanceId, 'changed_meanwhile', now);
        // Mit frisch geladenem Ziel: ist die Instanz inzwischen archiviert oder gestoppt, wird nicht geschrieben.
        const fresh = await this.loadTarget(instanceId);
        if (fresh === null) {
          await this.prisma.organisationSync.updateMany({ where: { instanceId }, data: { pullPending: false, pushPending: false } });
          return 'skipped';
        }
        return this.run(fresh, now, true);
      }
      if (put.status < 200 || put.status >= 300) return this.fail(instanceId, 'unexpected_response', now);
    }
    // Nach dem gelungenen PUT (nicht bei jedem Versuch): die Instanz hatte keinen Datensatz mehr.
    if (restoring && different.length > 0) {
      await writeSystemNote(this.prisma, companyId, `${SYNC_NOTE_PREFIX}${dayReadable(today())}: ${plain(app.name)} lieferte keinen Datensatz; der Stand der Verwaltung wurde dorthin neu geschrieben`);
      await this.audit.log({ userId: null, actor: `instance:${app.slug}`, action: AUDIT_ACTION.organisationInstanceEmptied, objectType: 'Company', objectId: companyId, afterValue: { instance: instanceId, app: app.slug, reason: 'not_found' } });
    }
    // Was die Verwaltung gewonnen hat, bleibt bei einem gescheiterten PUT erkennbar; festgehalten wird es erst nach dem Erfolg.
    await this.recordConflicts(companyId, instanceId, app, conflicts.filter((c) => c.winner === 'hub'), wire(result.merged), now);
    // `lastSent` erst nach dem gelungenen PUT. Bei einer ausstehenden Adresse steht hier die der Verwaltung (nicht die der
    // Instanz), sonst drehte der nächste Lauf sie zurück.
    await this.prisma.organisationSync.update({
      where: { id: sync.id },
      data: { lastSent: result.merged, lastSyncedAt: now, attempts: 0, nextAttemptAt: null, lastError: null, pendingSince: null },
    });
    return 'ok';
  }

  /**
   * Überschriebene Änderungen. Die SYSTEMnotiz (unveränderlich, Verlauf) nennt nur Feldnamen; die Werte stehen in einer
   * gewöhnlichen Notiz (änderbar, mit der Kontaktdatenlöschung entfernt), gekürzt und ohne Steuerzeichen: Text aus einer
   * Instanz darf sich nicht als Systemzeile ausgeben. Das Audit-Log trägt ebenfalls nur Feldnamen.
   */
  private async recordConflicts(
    companyId: string,
    instanceId: string,
    app: { slug: string; name: string },
    conflicts: readonly MergeConflict[],
    merged: Flat,
    now: Date,
  ): Promise<void> {
    if (conflicts.length === 0) return;
    const by = (c: MergeConflict) => (c.winner === 'instance' ? `der Änderung aus ${plain(app.name)}` : 'der Änderung in der Verwaltung');
    await writeSystemNote(
      this.prisma,
      companyId,
      `${SYNC_NOTE_PREFIX}${dayReadable(today())}: ${conflicts.map((c) => `${Object.keys(c.overwritten).join(', ')} überschrieben durch ${by(c)}`).join('; ')}`,
    );
    const values = conflicts.flatMap((c) =>
      Object.entries(c.overwritten).map(([p, v]) => `${p}: „${plain(v)}“ (gilt jetzt: „${plain(merged[p] ?? null)}“)`),
    );
    await this.prisma.note.create({
      data: { companyId, date: toDate(today()), text: `Überschriebene Werte beim Abgleich: ${values.join('; ')}`, bySystem: false },
    });
    await this.audit.log({
      userId: null,
      actor: `instance:${app.slug}`,
      action: AUDIT_ACTION.organisationConflict,
      objectType: 'Company',
      objectId: companyId,
      afterValue: { instance: instanceId, app: app.slug, units: conflicts.map((c) => ({ unit: c.unit, winner: c.winner })), at: now.toISOString() },
    });
  }

  /** Das Dokument für `PUT`: aus dem flachen Stand, nie mit voller IBAN; mit Metadaten, weiteren Apps und Betreiberdaten. */
  private async buildDocument(companyId: string, appSlug: string, flat: Flat, company: { organisationChangedAt: Date | null; organisationChangedByName: string | null; organisationChangedByRole: string | null }): Promise<OrganisationDocument> {
    const others = await this.prisma.subscription.findMany({
      where: { companyId, phase: { notIn: ['inquiry', 'ended'] }, app: { slug: { not: appSlug } } },
      select: { app: { select: { slug: true } } },
    });
    const creditor = await creditorOf(this.issuer);
    return documentFromFlat(
      flat,
      {
        changedBy: company.organisationChangedByName || company.organisationChangedByRole
          ? { name: company.organisationChangedByName, role: company.organisationChangedByRole }
          : null,
        changedAt: company.organisationChangedAt?.toISOString() ?? null,
        otherApps: others.map((o) => o.app.slug),
      },
      creditor,
    );
  }
}

/** Beginn der Verlaufsnotiz eines Konflikts; die Kontaktdatenlöschung erkennt sie daran und entfernt die Werte. */
export const SYNC_NOTE_PREFIX = 'Abgleich ';

/** Einzeilige Felder ohne Steuerzeichen und Zeilenumbrüche (zu Leerzeichen); nur der Mandatswortlaut darf mehrzeilig sein. */
const singleLine = (flat: Flat): Flat =>
  Object.fromEntries(
    Object.entries(flat).map(([path, value]) => {
      if (value === null || path === 'payment.mandate.text') return [path, value];
      const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
      return [path, cleaned === '' ? null : cleaned];
    }),
  );

const emptyFlat = (): Flat => Object.fromEntries(ORGANISATION_FIELDS.map((f) => [f.path, null]));
const mandatePaths = (): string[] => ORGANISATION_FIELDS.filter((f) => f.unit === 'mandate').map((f) => f.path);

/** Gläubigerdaten des Betreibers für den Zahlungsbereich der Apps (Name, Gläubiger-ID, Mandatswortlaut mit Platzhaltern). */
export async function creditorOf(issuerConfig: IssuerConfigService | undefined): Promise<OrganisationDocument['creditor']> {
  if (issuerConfig === undefined) return null;
  const { issuer } = await issuerConfig.current();
  return {
    name: issuer.name,
    id: issuer.creditorId,
    mandateText: mandateText({
      creditor: issuer.name,
      creditorId: issuer.creditorId,
      mandateReference: '{mandateReference}',
      accountHolder: '{accountHolder}',
      company: '{organisation}',
    }),
  };
}
