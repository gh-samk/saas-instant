import { Injectable, Logger } from '@nestjs/common';
import { isContactEmailConflict } from './organisation.errors';
import { ConfigService } from '@nestjs/config';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { baseUrl } from '../common/base-url';
import { generateToken, hashToken } from '../common/one-time-token';
import { companyContactEmailIndex } from '../crypto/field-crypto';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { CONFIRM_VALID_DAYS } from '../subscriptions/confirmation';

/** `requested`: ein Link ging hinaus; `pending`: es gibt schon einen offenen Antrag für diese Adresse (kein neuer Versand). */
export type RequestResult = 'requested' | 'pending' | 'unchanged' | 'taken' | 'no_mail' | 'limited' | 'expired';

const RESEND_AFTER_MS = 60 * 60 * 1000;
/** Neue Anträge je Organisation und Tag; schützt Postfächer vor einer App, die ständig neue Adressen meldet. */
const MAX_REQUESTS_PER_DAY = 3;

/**
 * DIE KONTAKTADRESSE ALS SCHLÜSSEL.
 *
 * Eine Adresse gehört zu genau einer Organisation (Blind-Index). Eine NEUE Kontaktadresse, die aus einer App kommt, gilt erst, wenn die neue Adresse sie per Klick bestätigt; bis dahin gehen Links und
 * Rechnungen an die bisherige. Die bisherige Adresse bekommt einen Hinweis. Eine Änderung durch die Verwaltung gilt als
 * bestätigt; den Hinweis bekommt die alte Adresse trotzdem.
 */
@Injectable()
export class ContactEmailService {
  private readonly logger = new Logger(ContactEmailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Abgelaufene Anträge auf eine neue Kontaktadresse (alle, oder nur die einer Organisation): Die Instanz, die sie meldete,
   * hält die Adresse noch. Ihr Stand gilt als bekannt (`lastSent`), damit der Abgleich die bisherige Adresse dorthin
   * zurückschickt, statt den Antrag jede Nacht neu zu stellen. Der Abgleich wird vorgemerkt.
   */
  async releaseExpired(now = new Date(), companyId?: string): Promise<number> {
    const expired = await this.prisma.emailConfirmation.findMany({
      where: { kind: 'contact_change', expiresAt: { lt: now }, ...(companyId === undefined ? {} : { companyId }) },
    });
    for (const row of expired) {
      await this.prisma.emailConfirmation.deleteMany({ where: { id: row.id } });
      if (row.newEmail === null) continue;
      const syncs = await this.prisma.organisationSync.findMany({
        where: { instance: { is: { subscription: { is: { companyId: row.companyId } } } } },
        select: { id: true, lastSent: true },
      });
      for (const sync of syncs) {
        if (sync.lastSent === null) continue;
        await this.prisma.organisationSync.update({
          where: { id: sync.id },
          data: { lastSent: { ...(sync.lastSent as Record<string, string | null>), 'contact.email': row.newEmail }, pullPending: true, nextAttemptAt: null, pendingSince: now },
        });
      }
    }
    return expired.length;
  }

  /** Gehört die Adresse schon einer ANDEREN Organisation? */
  async isTaken(email: string, exceptCompanyId?: string): Promise<boolean> {
    const found = await this.prisma.company.findFirst({
      where: {
        contactEmailIdx: companyContactEmailIndex(email),
        ...(exceptCompanyId === undefined ? {} : { id: { not: exceptCompanyId } }),
      },
      select: { id: true },
    });
    return found !== null;
  }

  /**
   * Beantragt eine neue Kontaktadresse. Die Organisation behält ihre bisherige, bis die neue bestätigt ist. Eine Adresse,
   * die schon einer anderen Organisation gehört, ergibt `taken` und löst nichts aus (kein Postfach wird behelligt).
   */
  async requestChange(companyId: string, newEmail: string, appSlug: string): Promise<RequestResult> {
    const email = newEmail.trim();
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { name: true, contactEmail: true },
    });
    const previous = (company?.contactEmail ?? '').trim();
    if (company === null || email === '') return 'no_mail';
    if (previous.toLowerCase() === email.toLowerCase()) return 'unchanged';
    if (await this.isTaken(email, companyId)) {
      this.logger.warn(`Neue Kontaktadresse für Organisation ${companyId} abgelehnt: gehört einer anderen Organisation.`);
      return 'taken';
    }
    const app = await this.prisma.app.findFirst({ where: { slug: appSlug, active: true }, select: { id: true } });
    if (app === null) return 'no_mail';

    // JE ORGANISATION UND ADRESSE EIN OFFENER ANTRAG. Meldet eine App dieselbe Adresse bei jedem Abgleich erneut, entsteht
    // kein neuer Antrag und keine neue Mail an die alte Adresse; der Link geht höchstens einmal pro Stunde noch einmal hinaus
    // (mit neuem Token: gespeichert ist nur der Hash, der alte Link gilt dann nicht mehr).
    const now = Date.now();
    // Ein abgelaufener Antrag wird zuerst wie nachts zurückgenommen (mit `lastSent`); in diesem Lauf entsteht kein neuer.
    if ((await this.releaseExpired(new Date(now), companyId)) > 0) return 'expired';
    const rows = await this.prisma.emailConfirmation.findMany({ where: { companyId, kind: 'contact_change', expiresAt: { gt: new Date(now) } } });
    const open = rows.find((row) => (row.newEmail ?? '').trim().toLowerCase() === email.toLowerCase());
    if (open === undefined) {
      const requestedToday = await this.prisma.auditLog.count({
        where: { objectId: companyId, action: AUDIT_ACTION.contactEmailRequested, timestamp: { gt: new Date(now - 24 * 60 * 60 * 1000) } },
      });
      if (requestedToday >= MAX_REQUESTS_PER_DAY) {
        this.logger.warn(`Neue Kontaktadresse für Organisation ${companyId} abgelehnt: mehr als ${MAX_REQUESTS_PER_DAY} Anträge in 24 Stunden.`);
        return 'limited';
      }
    }
    // Je Organisation höchstens EIN offener Antrag: Anträge für andere Adressen sind überholt und werden gelöscht.
    await this.prisma.emailConfirmation.deleteMany({ where: { companyId, kind: 'contact_change', ...(open === undefined ? {} : { id: { not: open.id } }) } });
    if (open !== undefined) {
      if (now - open.sentAt.getTime() < RESEND_AFTER_MS) return 'pending';
      const again = generateToken();
      await this.prisma.emailConfirmation.update({ where: { id: open.id }, data: { tokenHash: hashToken(again), sentAt: new Date(now) } });
      await this.attempt('Bestätigung der neuen Kontaktadresse', () =>
        this.mail.sendContactChangeConfirmation(email, company.name, `${baseUrl(this.config)}/api/organisation/confirm/${again}`, CONFIRM_VALID_DAYS, appSlug),
      );
      return 'requested';
    }

    const token = generateToken();
    await this.prisma.emailConfirmation.deleteMany({ where: { kind: 'attach_subscription', expiresAt: { lt: new Date(now) } } });
    await this.prisma.emailConfirmation.create({
      data: {
        kind: 'contact_change',
        companyId,
        appId: app.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(now + CONFIRM_VALID_DAYS * 24 * 60 * 60 * 1000),
        newEmail: email,
      },
    });
    await this.audit.log({
      userId: null,
      actor: `app:${appSlug}`,
      action: AUDIT_ACTION.contactEmailRequested,
      objectType: 'Company',
      objectId: companyId,
      afterValue: { app: appSlug },
    });
    const link = `${baseUrl(this.config)}/api/organisation/confirm/${token}`;
    await this.attempt('Bestätigung der neuen Kontaktadresse', () =>
      this.mail.sendContactChangeConfirmation(email, company.name, link, CONFIRM_VALID_DAYS, appSlug),
    );
    // Der Hinweis an die bisherige Adresse geht nur einmal je Antrag hinaus.
    if (previous !== '') {
      await this.attempt('Hinweis an die bisherige Kontaktadresse', () =>
        this.mail.sendContactAddressNote(previous, email, company.name, 'requested'),
      );
    }
    return 'requested';
  }

  /** Hinweis an die Kontaktadresse: Zahlungsdaten bzw. Mandat wurden in einer App geändert (im Design dieser App, IBAN maskiert). */
  async mandateChanged(companyId: string, appSlug: string, maskedIban: string | null): Promise<void> {
    const company = await this.prisma.company.findUnique({ where: { id: companyId }, select: { name: true, contactEmail: true } });
    const to = (company?.contactEmail ?? '').trim();
    if (company === null || to === '') return;
    await this.attempt('Hinweis zu geänderten Zahlungsdaten', () => this.mail.sendMandateChangeNote(to, company.name, maskedIban, appSlug));
  }

  /** Der Klick auf den Bestätigungslink: macht die neue Adresse zur Kontaktadresse. `null` = Link ungültig. */
  async confirm(token: string): Promise<{ companyId: string } | null> {
    const hash = hashToken(token);
    const row = await this.prisma.emailConfirmation.findUnique({ where: { tokenHash: hash } });
    if (row === null || row.kind !== 'contact_change' || row.newEmail === null) return null;
    if (row.expiresAt.getTime() <= Date.now()) return null;
    if (await this.isTaken(row.newEmail, row.companyId)) return null;
    const newEmail = row.newEmail;
    const before = await this.prisma.company.findUnique({ where: { id: row.companyId }, select: { name: true, contactEmail: true } });
    const previous = (before?.contactEmail ?? '').trim();
    const companyName = before?.name ?? '';
    // Einmalig, und verbraucht erst mit dem gelungenen Schreiben: Beides in einer Transaktion. Ist die Adresse inzwischen
    // vergeben (Wettlauf, Eindeutigkeitsindex), bleibt der Token unverbraucht und es wird nichts geschrieben.
    try {
      const used = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.emailConfirmation.deleteMany({ where: { id: row.id } });
        if (count !== 1) return false;
        await tx.company.update({
          where: { id: row.companyId },
          data: {
            contactEmail: newEmail,
            organisationChangedAt: new Date(),
            organisationChangedByName: null,
            organisationChangedByRole: 'contact',
          },
        });
        return true;
      });
      if (!used) return null;
    } catch (error) {
      if (isContactEmailConflict(error)) return null;
      throw error;
    }
    // Alle anderen offenen Anträge der Organisation sind damit überholt.
    await this.prisma.emailConfirmation.deleteMany({ where: { companyId: row.companyId, kind: 'contact_change' } });
    await this.audit.log({
      userId: null,
      actor: 'registration',
      action: AUDIT_ACTION.contactEmailConfirmed,
      objectType: 'Company',
      objectId: row.companyId,
    });
    // Die bisherige Adresse erfährt, dass die Kontaktadresse gewechselt hat.
    if (previous !== '' && previous.toLowerCase() !== newEmail.toLowerCase()) {
      await this.attempt('Hinweis an die bisherige Kontaktadresse', () =>
        this.mail.sendContactAddressNote(previous, newEmail, companyName, 'changed'),
      );
    }
    return { companyId: row.companyId };
  }

  /** Eine Änderung durch die Verwaltung gilt als bestätigt; die alte Adresse bekommt den Hinweis trotzdem. */
  async adminChanged(
    companyId: string,
    previous: string | null,
    newEmail: string,
    companyName: string,
    actor: { userId: string | null; name: string },
  ): Promise<void> {
    // Offene Anträge aus Apps sind mit der Entscheidung der Verwaltung überholt.
    await this.prisma.emailConfirmation.deleteMany({ where: { companyId, kind: 'contact_change' } });
    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.contactEmailAdminChanged,
      objectType: 'Company',
      objectId: companyId,
    });
    const old = (previous ?? '').trim();
    if (old === '' || old.toLowerCase() === newEmail.trim().toLowerCase()) return;
    await this.attempt('Hinweis an die bisherige Kontaktadresse', () =>
      this.mail.sendContactAddressNote(old, newEmail.trim(), companyName, 'changed'),
    );
  }

  /** Meldet eine App wieder die bisherige Adresse, ist ihr eigener offener Antrag zurückgenommen. */
  async withdraw(companyId: string, appSlug: string): Promise<void> {
    const app = await this.prisma.app.findFirst({ where: { slug: appSlug }, select: { id: true } });
    if (app === null) return;
    await this.prisma.emailConfirmation.deleteMany({ where: { companyId, appId: app.id, kind: 'contact_change' } });
  }

  /** Mailfehler dürfen die Änderung nicht kippen; sie stehen im Log. */
  private async attempt(what: string, send: () => Promise<void>): Promise<void> {
    try {
      await send();
    } catch (error) {
      this.logger.error(`${what} ging nicht hinaus: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
