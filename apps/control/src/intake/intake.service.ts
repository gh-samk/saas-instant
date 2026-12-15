import { Injectable, Logger, Optional } from '@nestjs/common';
import { today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { isHttpUrl } from '../common/http-url';
import { writeSystemNote } from '../notes/system-note';
import { PrismaService } from '../prisma/prisma.service';
import { IssuerConfigService } from '../invoices/document/issuer.config';
import { assignNextMandateReference } from '../companies/mandate-number-sequence';
import {
  missingDetails,
  type MissingDetail,
} from '../companies/completeness';
import type { IntakeDetails } from './dto/intake.dto';
import { IntakeSendService } from './intake-send.service';
import { IntakeAccessService } from './intake-access.service';
import { IntakeCompletionHook } from './intake-completion.hook';
import { ContactEmailService } from '../organisation/contact-email.service';
import { isContactEmailConflict } from '../organisation/organisation.errors';
import { OrganisationSyncService } from '../organisation/organisation-sync.service';
import { mandateText } from './mandate-text';
import { PaidTerms } from './steps';

/** Was beim Absenden herauskommt. */
export type IntakeResult =
  | { kind: 'saved' }
  /** Der Zugang war schon eingelöst — die Angaben sind bereits da. */
  | { kind: 'already_there' }
  | { kind: 'incomplete'; error: MissingDetail[] }
  /** Eine Angabe ist da, aber unzulässig (z. B. eine Website ohne http/https). */
  | { kind: 'invalid'; error: { field: string; message: string }[] };

export const WEBSITE_MESSAGE =
  'Bitte die Website mit http:// oder https:// angeben.';

@Injectable()
export class IntakeService {
  private readonly logger = new Logger(IntakeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly accesses: IntakeAccessService,
    private readonly issuer: IssuerConfigService,
    private readonly send: IntakeSendService,
    /** Meldet einen abgeschickten Bogen einer Registrierung weiter; ohne ihn (Tests) bleibt es beim Speichern. */
    @Optional() private readonly completion?: IntakeCompletionHook,
    /** Eine neue Kontaktadresse aus dem Formular gilt erst nach Bestätigung; ohne ihn (Tests) wird sie wie bisher gesetzt. */
    @Optional() private readonly contactEmail?: ContactEmailService,
    @Optional() private readonly organisation?: OrganisationSyncService,
  ) {}

  /**
   * =======================================================================
   * DAS ABSENDEN — alles oder nichts
   * =======================================================================
   *
   * EINE TRANSAKTION für Einlösung, Mandatsreferenz, Organisation, Notiz und
   * Audit. Scheitert irgendetwas davon, ist auch der Zugang nicht eingelöst
   * und der Link weiterhin gültig. Deshalb braucht es hier kein `gibFrei()`
   * wie beim Notfall-Token: Ein Rollback nimmt die Reservierung mit.
   *
   * DIE PRÜFUNG LÄUFT VOLLSTÄNDIG NOCH EINMAL. Die Schrittprüfungen im
   * Controller sind Bequemlichkeit für die Ausfüllende, keine Zusicherung —
   * ein direkter POST auf den letzten Schritt umgeht sie alle (Regel 2).
   */
  async save(
    token: string,
    details: IntakeDetails,
    source: InquirySource,
  ): Promise<IntakeResult> {
    const checked = await this.accesses.check(token);
    if (!checked) return { kind: 'already_there' };

    const paymentMethod = details['paymentMethod'] ?? null;
    const perDirectDebit = paymentMethod === 'direct_debit';

    // Der Datensatz, wie er nach dem Schreiben aussähe — daran wird geprüft.
    const draft = {
      name: details['name'] ?? '',
      legalForm: details['legalForm'] ?? null,
      street: details['street'] ?? null,
      houseNumber: details['houseNumber'] ?? null,
      postalCode: details['postalCode'] ?? null,
      city: details['city'] ?? null,
      contactName: details['contactName'] ?? null,
      contactEmail: details['contactEmail'] ?? null,
      contactPhone: details['contactPhone'] ?? null,
      paymentInterval: (details['paymentInterval'] ?? null) as never,
      paymentMethod: (paymentMethod ?? null) as never,
      iban: perDirectDebit ? (details['iban'] ?? null) : null,
      accountHolder: perDirectDebit ? (details['accountHolder'] ?? null) : null,
      // Das Mandat gilt als erteilt, sobald das Häkchen steht — geprüft wird
      // SERVERSEITIG: `required` im Markup blockt den Browser, nicht einen
      // direkten POST.
      sepaMandateGrantedAt:
        perDirectDebit && details['mandate'] === 'ja' ? new Date() : null,
    };

    const error = missingDetails(draft);
    // ZAHLENDE BUCHUNG: AGB und AVV müssen angenommen sein — serverseitig, nicht nur im Formular.
    if (checked.paid) {
      for (const term of PaidTerms) {
        if (details[term.name] !== 'ja') error.push({ field: term.name, label: term.label });
      }
    }
    if (error.length > 0) return { kind: 'incomplete', error };

    // Die Website wird in der Verwaltung als Link gerendert. Ohne diese
    // Prüfung käme `javascript:…` aus dem öffentlichen Formular dorthin.
    const website = details['website'] ?? '';
    if (website !== '' && !isHttpUrl(website)) {
      return {
        kind: 'invalid',
        error: [{ field: 'website', message: WEBSITE_MESSAGE }],
      };
    }

    const day = today();
    const a = (await this.issuer.current()).issuer;

    const attempt = (forceKeep: boolean) => this.prisma.$transaction(async (tx) => {
      // ZUERST einlösen: Trifft das bedingte UPDATE keine Zeile, war jemand
      // schneller, und nichts weiter darf geschehen.
      const redeemed = await this.accesses.resolveA(tx, checked.accessId);
      if (!redeemed) return 'already_there' as const;

      const mandateReference = perDirectDebit
        ? await assignNextMandateReference(tx, Number(day.slice(0, 4)))
        : null;

      // Der Wortlaut entsteht HIER, aus den Werten des Servers — nicht aus
      // dem Formular. Sonst diktierte der Absender seinen eigenen Nachweis.
      const wording =
        perDirectDebit && mandateReference
          ? mandateText({
              creditor: a.name,
              creditorId: a.creditorId,
              mandateReference,
              accountHolder: draft.accountHolder ?? draft.name,
              company: draft.name,
            })
          : null;

      // Der Rhythmus gehört den Abos: Er gilt für alle laufenden Abos der
      // Organisation (UI 2.0: Rhythmus je App). Ohne Abo bleibt er ungespeichert.
      const { paymentInterval, contactEmail: enteredEmail, ...companyData } = draft;
      // DIE KONTAKTADRESSE ÄNDERT DAS FORMULAR NICHT SOFORT. Hat die Organisation schon eine, bleibt sie, bis die neue
      // bestätigt ist; sonst ginge der Einrichtungslink nach der Bestätigung an eine unbestätigte Adresse.
      const current = await tx.company.findUnique({ where: { id: checked.companyId }, select: { contactEmail: true } });
      const currentEmail = (current?.contactEmail ?? '').trim();
      // Auch bei leerer Adresse: gehört die eingegebene schon einer anderen Organisation, wird sie nicht geschrieben, sondern
      // geht (und scheitert dort still) über die Bestätigung.
      const entered = (enteredEmail ?? '').trim();
      const differs = this.contactEmail !== undefined && entered !== '' && currentEmail.toLowerCase() !== entered.toLowerCase();
      const keepEmail = forceKeep || differs && (currentEmail !== '' || (await (this.contactEmail as ContactEmailService).isTaken(entered, checked.companyId)));
      if (paymentInterval !== null) {
        await tx.subscription.updateMany({
          where: { companyId: checked.companyId, phase: { not: 'ended' } },
          data: { paymentInterval },
        });
      }
      await tx.company.update({
        where: { id: checked.companyId },
        data: {
          ...companyData,
          ...(keepEmail ? {} : { contactEmail: enteredEmail }),
          website: details['website'] || null,
          contactRole: details['contactRole'] || null,
          deputyName: details['deputyName'] || null,
          deputyEmail: details['deputyEmail'] || null,
          deputyPhone: details['deputyPhone'] || null,
          ...this.billingAddress(details),
          ...(perDirectDebit
            ? {
                bic: details['bic'] || null,
                sepaMandateReference: mandateReference,
                sepaMandateDate: toDate(day),
                sepaMandateText: wording,
                sepaMandateIp: source.ip,
              }
            : {}),
          intakeCompletedAt: toDate(day),
        },
      });

      // KEIN Fremdtext in der Systemnotiz ([K1]): Sie ist unveränderlich, und
      // was ein Unbeteiligter geschickt hat, gehört nicht hinein.
      await writeSystemNote(
        tx,
        checked.companyId,
        perDirectDebit
          ? `Aufnahmeangaben über das Formular eingegangen, SEPA-Mandat ${mandateReference} erteilt`
          : 'Aufnahmeangaben über das Formular eingegangen',
        day,
      );

      await this.audit.log(
        {
          userId: null,
          actor: 'aufnahmeformular',
          action: AUDIT_ACTION.intakeReceived,
          objectType: 'Company',
          objectId: checked.companyId,
          // NIEMALS die IBAN: Das Audit-Log hat keinen Löschweg.
          //
          // DAS FELD HEISST NICHT `ibanGesetzt`. Der Säuberer des Audit-Logs
          // vergleicht Feldnamen als Teilzeichenkette; `ibanGesetzt` enthält
          // „iban" und wurde deshalb zu `«entfernt»` — nachgemessen am
          // 07.09.2026 am echten Eintrag. Damit war die eine Angabe, die das
          // Feld tragen sollte, gerade nicht mehr ablesbar: `true` und
          // `false` sahen gleich aus. Der Säuberer hat recht und bleibt, wie
          // er ist; der Feldname weicht aus.
          afterValue: {
            paymentInterval: draft.paymentInterval,
            paymentMethod: draft.paymentMethod,
            bankDetailsStored: perDirectDebit,
            ...(mandateReference ? { mandateReference } : {}),
            // Der Wortlaut, dem zugestimmt wurde: vom Server, nicht aus dem Formular.
            ...(checked.paid ? { accepted: PaidTerms.map((f) => f.label) } : {}),
          },
          ...source,
        },
        tx,
      );

      return { kind: 'saved' as const, mandateReference, newEmail: keepEmail ? (enteredEmail ?? '').trim() : null };
    });
    // Wettlauf um dieselbe Adresse (Eindeutigkeitsindex): zweiter Versuch, die Adresse geht dann über die Bestätigung.
    const result = await attempt(false).catch((error: unknown) => {
      if (isContactEmailConflict(error)) return attempt(true);
      throw error;
    });

    if (result === 'already_there') return { kind: 'already_there' };

    // Nach dem Speichern: die Bestätigung der neuen Adresse und die Verteilung an die Instanzen. Scheitert eines davon,
    // stehen die Angaben trotzdem; der nächtliche Abgleich holt die Verteilung nach.
    try {
      if (result.newEmail !== null) {
        const sub = await this.prisma.subscription.findFirst({
          where: checked.subscriptionId === null ? { companyId: checked.companyId } : { id: checked.subscriptionId },
          select: { app: { select: { slug: true } } },
        });
        if (sub !== null) await this.contactEmail?.requestChange(checked.companyId, result.newEmail, sub.app.slug);
      }
      await this.organisation?.companyChanged(checked.companyId, { actor: { name: null, role: 'customer' } });
    } catch (error) {
      this.logger.error(`Folgearbeit zu den Aufnahmeangaben (Organisation ${checked.companyId}) scheiterte: ${String(error)}`);
    }

    // Der Eingang aendert keinen Status: die Testphase beginnt mit dem
    // Wechsel von Hand, der Aufnahmelink geht erst dabei hinaus.
    //
    // ZULETZT und ausserhalb jeder Transaktion: Die Meldung ist der zweite
    // Weg, auf dem die Betreiberin vom Eingang erfährt — nach der
    // Systemnotiz. Sie scheitert leise; die Angaben stehen bereits.
    await this.send.reportReceipt(
      checked.companyId,
      draft.name,
      result.mandateReference,
    );

    // Gehört der Zugang zu einer Registrierung, geht es dort weiter (Testphase starten bzw. Freigabe anfordern).
    if (checked.subscriptionId !== null) await this.completion?.run(checked.subscriptionId);

    return { kind: 'saved' };
  }

  /**
   * Die Rechnungsadresse — oder nichts, wenn „wie oben" angehakt ist.
   *
   * Bewusst NICHT die Anschrift hineinkopieren: Ein leeres Feld heisst „wie
   * oben" und bleibt richtig, wenn sich die Anschrift ändert. Eine Kopie
   * hätte ab dem ersten Umzug zwei Wahrheiten.
   */
  private billingAddress(details: IntakeDetails): Record<string, unknown> {
    if (details['billingSameAsAbove'] === 'ja') {
      return {
        billingName: null,
        billingStreet: null,
        billingHouseNumber: null,
        billingPostalCode: null,
        billingCity: null,
      };
    }
    return {
      billingName: details['billingName'] || null,
      billingStreet: details['billingStreet'] || null,
      billingHouseNumber: details['billingHouseNumber'] || null,
      billingPostalCode: details['billingPostalCode'] || null,
      billingCity: details['billingCity'] || null,
      billingEmail: details['billingEmail'] || null,
    };
  }
}
