import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { InquiryKind } from '.prisma/control-client';
import { AUDIT_ACTION } from '../audit/audit.service';
import { baseUrl } from '../common/base-url';
import type { InquirySource } from '../common/inquiry-source';
import { SubdomainTakenError } from '../instances/instance.errors';
import { InstanceService } from '../instances/instance.service';
import { SUBDOMAIN_MAX } from '../instances/subdomain';
import { MailService } from '../mail/mail.service';
import { writeSystemNote } from '../notes/system-note';
import { domainQuotaKey, quotaParts } from '../public/quota-key';
import type { DbClient } from '../prisma/db-client';
import { PrismaService } from '../prisma/prisma.service';
import { CONFIRM_VALID_DAYS } from '../subscriptions/confirmation';
import { SubscriptionNotFoundError } from '../subscriptions/subscription.errors';
import { SubscriptionService } from '../subscriptions/subscription.service';
import type { SubscriptionResponse } from '../subscriptions/subscription.response';
import { recordSentMail } from '../mail/delivery-record';
import { asSubscription, SUBSCRIPTION_INCLUDE, withTierLabel } from '../subscriptions/subscription.response';
import { termsLinks, termsProof, type TermsLink } from './paid-terms';

/** Wer handelt — aus der Sitzung. */
interface Actor {
  userId: string | null;
  name: string;
}

/** Der Handelnde bei allem, was der Kunde über den öffentlichen Weg selbst auslöst. */
const REGISTRATION_ACTOR: Actor = { userId: null, name: 'registration' };


export type ConfirmResult =
  | { kind: 'invalid' }
  /** Zahlende Buchung ohne angenommene AGB und AVV: nichts wurde bestätigt, der Link gilt weiter. */
  | { kind: 'terms_missing' }
  /** Demo bestätigt (Weg 2); die Zugangsdaten sind hinausgegangen oder nicht. */
  | { kind: 'demo'; sent: boolean }
  /** Trial/Buchung bestätigt; `booking`: zahlende Buchung, sie wartet auf die Freigabe. */
  | { kind: 'confirmed'; booking: boolean };

/**
 * Der Weg einer Registrierung über den öffentlichen Anfrageweg, nach der Anfrage:
 *
 *   Bestätigungslink (Double-Opt-in) → Testphase: Instanz + Einladung
 *                                    → Buchung: wartet auf Freigabe → Freigabe/Absage
 *
 * Die Angaben zur Organisation trägt die Kundin nicht hier ein, sondern in der Einrichtung ihrer App (Instanz-Vertrag 2).
 *
 * Die Zustandsänderungen am Abo stehen im `SubscriptionService` (dort sind alle Abo-Schreibzugriffe
 * gebündelt); dieser Dienst verbindet sie mit Zugang, Instanz und Post.
 */
/** Obergrenze automatisch angelegter Instanzen je App in 24 Stunden (Testphase ohne Freigabe). */

export const AUTOMATIC_INSTANCES_PER_APP_PER_DAY = 10;

/** Angaben der Registrierung für die Prüfung (siehe `RegistrationService.detail`). */

export interface RegistrationDetail {
  subscriptionId: string;
  companyId: string;
  appId: string;
  appSlug: string;
  /** Freitext der Kundschaft aus dem Anfrageformular; `null`, wenn keiner übermittelt wurde. */
  message: string | null;
  /** AGB-Zustimmung zur Anfrage: Stand (Version), Wortlaut und Zeitpunkt aus dem Audit-Log. */
  terms: { version: string; wording: string; acceptedAt: string } | null;
  /** Bei zahlender Buchung: die bei der Bestätigung angenommenen Bedingungen (Wortlaut) und der Zeitpunkt. */
  paidTerms: { accepted: string[]; acceptedAt: string } | null;
}

@Injectable()

export class RegistrationService {
  private readonly logger = new Logger(RegistrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly subscriptions: SubscriptionService,
    private readonly instances: InstanceService,
    private readonly mail: MailService,
  ) {}

  /** Der Klick auf den Bestätigungslink: Adresse bestätigt, dann (Testphase/Buchung) geht es mit Instanz bzw. Freigabe weiter. */
  async confirm(token: string, source: InquirySource, accepted: string[] | null = null): Promise<ConfirmResult> {
    // Serverseitig, nicht nur im Formular: ein direkter POST ohne Häkchen bestätigt keine zahlende Buchung.
    const paidApp = await this.subscriptions.paidRegistrationApp(token);
    if (paidApp !== null && accepted === null) return { kind: 'terms_missing' };
    const proof = paidApp === null ? undefined : termsProof(this.mail.legalLinksOf(paidApp));
    const now = new Date();
    const confirmed = await this.prisma.$transaction(async (tx) => {
      const c =
        (await this.subscriptions.confirmRegistration(token, tx, source, now, proof)) ??
        (await this.subscriptions.confirmAttach(token, tx, source, now, proof));
      if (c === null) return null;
      // Die Adresse ist bestätigt: ihre Mails zählen nicht mehr zum Domänenkontingent, und die Domäne gilt als
      // „hat schon bestätigt" (siehe `PublicService.withQuota`).
      // Nur die Zeilen DIESER Domäne: sonst könnte jemand mit einer eigenen bestätigten Adresse die Grenze einer
      // fremden Domäne aufheben, in die er vorher eine Anfrage gestellt hat.
      const { appId } = await tx.subscription.findUniqueOrThrow({ where: { id: c.id }, select: { appId: true } });
      const parts = quotaParts(c.email);
      const domainKey = parts === null ? null : domainQuotaKey(appId, parts.domain);
      if (domainKey !== null) {
        await tx.$executeRaw`UPDATE "MailDelivery" SET "quotaDomainHash" = ${'ok:' + domainKey} WHERE "companyId" = ${c.companyId} AND "appId" = ${appId} AND "quotaDomainHash" = ${domainKey}`;
      }
      return { c };
    });
    if (confirmed === null) return { kind: 'invalid' };

    if (confirmed.c.kind === 'demo') {
      try {
        await this.mail.sendDemoAccess(confirmed.c.email, confirmed.c.appSlug);
        return { kind: 'demo', sent: true };
      } catch (error) {
        this.logger.error(
          `Demo-Zugang nach Bestätigung (Abo ${confirmed.c.id}) ging nicht hinaus: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        return { kind: 'demo', sent: false };
      }
    }
    await this.afterConfirmation(confirmed.c.id);
    return { kind: 'confirmed', booking: confirmed.c.kind === 'paid' };
  }

  /** Bei zahlender Buchung: die Verweise auf AGB und AVV, die die Seite zeigt (leer, wenn das Manifest keine hat); sonst `null`. */
  async paidTerms(token: string): Promise<{ links: TermsLink[] } | null> {
    const app = await this.subscriptions.paidRegistrationApp(token);
    return app === null ? null : { links: termsLinks(this.mail.legalLinksOf(app)) };
  }

  /** Weg 2: das Personal löst die Bestätigungsmail für ein Abo aus; das Abo steht dann „wartet auf Bestätigung". */
  async requestConfirmation(
    subscriptionId: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<{ sent: boolean; email: string }> {
    const issued = await this.subscriptions.issueConfirmation(subscriptionId, actor, source);
    try {
      await this.mail.sendRegistrationConfirmation(
        issued.email,
        this.link(issued.token),
        CONFIRM_VALID_DAYS,
        issued.kind,
        issued.appSlug,
      );
      return { sent: true, email: issued.email };
    } catch (error) {
      this.logger.error(
        `Bestätigungsmail zu Abo ${subscriptionId} ging nicht hinaus: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return { sent: false, email: issued.email };
    }
  }

  /** Freigabe: Phase `paying`, danach Instanz anlegen; die Einladung geht hinaus, sobald sie bereit ist. */
  async approve(subscriptionId: string, actor: Actor, source: InquirySource, priceTierKey?: string): Promise<SubscriptionResponse> {
    const { companyId } = await this.subscriptions.approve(subscriptionId, actor, source, priceTierKey);
    await this.provision(subscriptionId, companyId);
    return this.response(subscriptionId);
  }

  /** Absage: Phase `ended`, Absage-Mail an die Kontaktadresse (scheitert sie, steht die Absage trotzdem). */
  async reject(subscriptionId: string, actor: Actor, source: InquirySource, reason?: string): Promise<SubscriptionResponse> {
    const { companyId, appSlug } = await this.subscriptions.reject(subscriptionId, actor, source, reason);
    const company = await this.prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { name: true, contactEmail: true },
    });
    const email = (company.contactEmail ?? '').trim();
    if (email !== '') {
      try {
        const sent = await this.mail.sendRegistrationRejected(email, company.name, appSlug);
        if (sent !== undefined) {
          await recordSentMail(this.prisma, { companyId, appSlug, email, mail: sent }).catch((error: unknown) =>
            this.logger.error(`Nachweis zur Absage von Abo ${subscriptionId} fehlt: ${String(error)}`),
          );
        }
      } catch (error) {
        this.logger.error(
          `Absage zu Abo ${subscriptionId} ging nicht hinaus: ${error instanceof Error ? error.message : String(error)}`,
        );
        await writeSystemNote(this.prisma, companyId, 'Die Absage-Mail ging nicht hinaus – bitte selbst absagen.');
      }
    }
    return this.response(subscriptionId);
  }

  /**
   * Was die Kundschaft bei der Registrierung angegeben hat, für die Prüfung vor Freigabe oder Absage: ihre Nachricht
   * (aus der Notiz zur öffentlichen Anfrage) und der Nachweis der Zustimmung (aus dem Audit-Log: Stand und Wortlaut
   * der AGB zur Anfrage, mit Zeitpunkt).
   * Nichts davon wird hier neu gespeichert.
   */
  async detail(subscriptionId: string): Promise<RegistrationDetail> {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: { id: true, companyId: true, appId: true, app: { select: { slug: true } } },
    });
    if (sub === null) throw new SubscriptionNotFoundError();
    const [notes, entries] = await Promise.all([
      this.prisma.note.findMany({
        // `text` ist verschlüsselt und nicht abfragbar: die jüngsten Fremdnotizen werden im Speicher gefiltert.
        where: { companyId: sub.companyId, bySystem: false },
        orderBy: [{ date: 'desc' }, { sequence: 'desc' }],
        select: { text: true },
        take: 30,
      }),
      this.prisma.auditLog.findMany({
        where: {
          // Die Anfrage hängt an der Organisation, die Bestätigung an dem Abo (bei „anhängen“ an dem neuen).
          OR: [
            { objectId: sub.companyId, action: { in: [AUDIT_ACTION.publicInquiryReceived, AUDIT_ACTION.publicInquiryDuplicate] } },
            { objectId: sub.id, action: { in: [AUDIT_ACTION.registrationConfirmed, AUDIT_ACTION.registrationAttached] } },
          ],
        },
        orderBy: { timestamp: 'desc' },
        select: { action: true, timestamp: true, afterValue: true },
        take: 50,
      }),
    ]);
    let message: string | null = null;
    for (const note of notes.filter((n) => n.text.startsWith('Übermittelte Angaben'))) {
      const found = /^Nachricht: „(.*)“$/m.exec(note.text);
      if (found?.[1]) {
        message = found[1];
        break;
      }
    }
    let terms: RegistrationDetail['terms'] = null;
    let paidTerms: RegistrationDetail['paidTerms'] = null;
    for (const entry of entries) {
      const value = (entry.afterValue ?? {}) as { terms?: { state?: string; wording?: string }; accepted?: string[]; app?: string };
      if (paidTerms === null && value.app === sub.app.slug && Array.isArray(value.accepted)) {
        paidTerms = { accepted: value.accepted, acceptedAt: entry.timestamp.toISOString() };
      }
      if (terms === null && value.app === sub.app.slug && value.terms?.state && value.terms.wording) {
        terms = { version: value.terms.state, wording: value.terms.wording, acceptedAt: entry.timestamp.toISOString() };
      }
    }
    return { subscriptionId: sub.id, companyId: sub.companyId, appId: sub.appId, appSlug: sub.app.slug, message, terms, paidTerms };
  }

  /** Nach der bestätigten Adresse: Testphase starten bzw. Freigabe anfordern. */
  private async afterConfirmation(subscriptionId: string): Promise<void> {
    try {
      await this.afterConfirmationSteps(subscriptionId);
    } catch (error) {
      // Die Bestätigung steht; scheitert die Folgearbeit, sieht es das Personal an der Organisation (Notiz) und, wo die
      // Instanz fehlt, in der Aufgabe „Instanz fehlt".
      this.logger.error(
        `Folgearbeit nach der Bestätigung (Abo ${subscriptionId}) scheiterte: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      const sub = await this.prisma.subscription.findUnique({ where: { id: subscriptionId }, select: { companyId: true } });
      if (sub !== null) {
        await writeSystemNote(
          this.prisma,
          sub.companyId,
          'Die Folgearbeit nach der Bestätigung ist fehlgeschlagen – bitte Abo und Instanz prüfen und von Hand nachziehen.',
        );
      }
    }
  }

  private async afterConfirmationSteps(subscriptionId: string): Promise<void> {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      select: { registrationKind: true, companyId: true },
    });
    if (sub === null) return;
    const kind: InquiryKind | null = sub.registrationKind;
    if (kind === 'trial') {
      if ((await this.subscriptions.startTrialFromRegistration(subscriptionId)) === 'changed') {
        await this.provision(subscriptionId, sub.companyId, true);
      }
    } else if (kind === 'paid') {
      // Die Betreiberin erfährt vom Eingang über die Aufgabe „Registrierung prüfen".
      await this.subscriptions.markAwaitingApproval(subscriptionId);
    }
  }

  /**
   * Legt die Instanz an (Vorschau + Anlegen wie von Hand). Eine vergebene Subdomain bekommt eine Nummer.
   * Scheitert es, steht die Phase trotzdem (Kunde und Betreiberin sollen nicht auf eine Instanz warten, die
   * es nie geben wird): Notiz und Log sagen es, die Instanz lässt sich von Hand anlegen. Die Einladung schickt
   * der Aufbau selbst, sobald die Instanz aktiv ist.
   */
  private async provision(subscriptionId: string, companyId: string, automatic = false): Promise<void> {
    try {
      if (automatic) {
        // Die Testphase legt ohne Zutun des Personals an: je App und Tag nur begrenzt viele, sonst füllt eine
        // Catch-all-Domain die Instanzliste (und das Konto beim Anbieter). Gesperrt wird nur das Zählen und das
        // Schreiben der Zeile (`beforeCreate`, eine Sperre je App wie beim Rechnungslauf); die Aufrufe beim Anbieter
        // (Verfügbarkeit) laufen davor und nie unter der Sperre.
        const { appId } = await this.prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId }, select: { appId: true } });
        await this.createInstance(subscriptionId, companyId, async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'registration-instances:' + appId}))`;
          const today = await tx.instance.count({
            where: {
              createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
              subscription: { appId, registrationKind: { not: null } },
            },
          });
          if (today >= AUTOMATIC_INSTANCES_PER_APP_PER_DAY) {
            throw new Error(`Tagesgrenze erreicht (${AUTOMATIC_INSTANCES_PER_APP_PER_DAY} automatische Instanzen je App)`);
          }
        });
        return;
      }
      await this.createInstance(subscriptionId, companyId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(`Instanz zu Abo ${subscriptionId} ließ sich nicht automatisch anlegen: ${reason}`);
      await writeSystemNote(
        this.prisma,
        companyId,
        'Die Instanz ließ sich nicht automatisch anlegen – bitte von Hand anlegen und die Einladung senden.',
      );
    }
  }

  /** Vorschau und Anlage; eine vergebene Subdomain bekommt eine Nummer. */
  private async createInstance(
    subscriptionId: string,
    companyId: string,
    beforeCreate?: (tx: DbClient) => Promise<void>,
  ): Promise<void> {
    const { subdomain } = await this.instances.suggestion(companyId);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const candidate = attempt === 1 ? subdomain : `${subdomain.slice(0, SUBDOMAIN_MAX - 2)}-${attempt}`;
      try {
        await this.instances.createPreview(subscriptionId, candidate, REGISTRATION_ACTOR);
        await this.instances.create(subscriptionId, candidate, REGISTRATION_ACTOR, undefined, beforeCreate);
        return;
      } catch (error) {
        if (!(error instanceof SubdomainTakenError)) throw error;
      }
    }
    throw new Error('keine freie Subdomain gefunden');
  }

  private link(token: string): string {
    return `${baseUrl(this.config)}/api/registration/confirm/${token}`;
  }

  private async response(subscriptionId: string): Promise<SubscriptionResponse> {
    const row = await this.prisma.subscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      include: SUBSCRIPTION_INCLUDE,
    });
    return asSubscription(await withTierLabel(this.prisma, row));
  }
}
