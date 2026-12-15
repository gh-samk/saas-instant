import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '.prisma/control-client';
import type {
  InvoiceStatus,
  PaymentMethod,
  PaymentInterval,
  SubscriptionPhase,
} from '.prisma/control-client';
import { today, toDate } from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { dayReadable } from '../common/calendar';
import { writeSystemNote } from '../notes/system-note';
import { readLenient } from '../prisma/field-encryption';
import { PrismaService } from '../prisma/prisma.service';
import { ContactEmailTakenError, isContactEmailConflict } from '../organisation/organisation.errors';
import { ContactEmailService } from '../organisation/contact-email.service';
import { OrganisationSyncService, SYNC_NOTE_PREFIX } from '../organisation/organisation-sync.service';
import { decimalAsCent } from '../invoices/invoice.amount';
import { sum, paymentStateFrom } from '../invoices/invoice.response';
import { derivedStatus, lastChange } from '../subscriptions/subscription.status';
import { withTierLabels } from '../subscriptions/subscription.response';
import {
  asResponse,
  COMPANY_INCLUDE,
  type InquiriesResponse,
  asPaymentDetails,
  dayOrNull,
  type CompanyResponse,
  type CompanyShort,
  type CompanyRow,
  type PaymentDetailsResponse,
} from './company.response';
import { createAfterPrisma, masterDataAfterPrisma } from './company.data';
import {
  ConfirmationMatchesNotError,
  ContactDataDeleteBlockedError,
  MonthlyOnlyDirectDebitError,
  CompanyNotFoundError,
  CompanyNotDeletableError,
  type DeletionBlocker,
} from './company.errors';
import type {
  ContactPersonChangeDto,
  CompanyCreateDto,
  CompanyUpdateDto,
  CompanyListDto,
  PaymentDetailsDto,
} from './dto/company.dto';

/**
 * Wer handelt — aus der Sitzung, nicht aus dem Body.
 *
 * `userId` darf `null` sein: es gibt Akteure ohne Konto (der Zeitplan, das
 * öffentliche Formular). Der Klartextname steht deshalb immer daneben, genau
 * dafür hat `AuditLog.akteur` sein eigenes Feld.
 */
export interface Actor {
  userId: string | null;
  name: string;
}

const PER_PAGE_DEFAULT = 25;
const SEARCH_CACHE_TTL_MS = 60_000;

/** Welche Instanz in der Liste zählt, wenn es mehrere gibt: die aktivste zuerst. */
const INSTANCE_RANK = ['active', 'provisioning', 'paused', 'stopped', 'archived'] as const;

interface CompanySearchEntry {
  id: string;
  name: string;
  status: SubscriptionPhase;
  /** Name, Kontakt, E-Mail, Ort in Kleinschreibung. */
  haystack: string[];
}

/**
 * Rechnungszustaende, die kein Geld fordern: ein Entwurf noch nicht, eine
 * stornierte Rechnung nicht mehr.
 *
 * Bewusst eine veraenderliche Liste und kein `as const`: Prisma nimmt fuer
 * `notIn` nur ein `InvoiceStatus[]`.
 */
const NOT_DEMANDING: InvoiceStatus[] = ['draft', 'cancelled'];

/** Felder der Kurzform. Die Liste zeigt keine Bank- und Rechnungsdaten. */
/** Anzeigename, wenn der Name nicht entschluesselt werden konnte (Liste bleibt benutzbar). */
const UNREADABLE_NAME = '(nicht lesbar)';

const SHORT_SELECT = {
  id: true,
  name: true,
  city: true,
  contactName: true,
  contactEmail: true,
  createdAt: true,
  // Fuer Status, letzten Wechsel und die Spalte „Instanz": je Abo hoechstens eine Instanz.
  subscriptions: {
    select: { phase: true, lastPhaseChangeAt: true, instance: { select: { status: true } } },
  },
  // Fuer die Spalte „Offen". Entwuerfe und Stornos bleiben draussen: ein
  // Entwurf fordert kein Geld, eine stornierte Rechnung keines mehr.
  invoices: {
    where: { status: { notIn: NOT_DEMANDING } },
    select: {
      status: true,
      dueDate: true,
      paidAmount: true,
      cancelledInvoiceId: true,
      lines: { select: { grossAmount: true } },
    },
  },
} as const;


/**
 * Offener Betrag einer Organisation und ob davon etwas ueberfaellig ist.
 *
 * DIE ABLEITUNG WIRD AUFGERUFEN, NICHT WIEDERHOLT. `paymentStateFrom` ist die
 * einzige Stelle, die entscheidet, ob eine Rechnung offen ist — sie kennt die
 * Sonderfaelle (Storno sticht alles, Gutschrift gilt als ausgeglichen, sobald
 * erstattet wurde). Eine zweite Fassung hier waere die Stelle, an der Liste
 * und Rechnungsansicht eines Tages verschiedene Betraege zeigen.
 */
function openState(
  invoices: readonly {
    status: InvoiceStatus;
    dueDate: Date;
    paidAmount: Prisma.Decimal | null;
    cancelledInvoiceId?: string | null;
    lines: readonly { grossAmount: Prisma.Decimal }[];
  }[],
  todayDay: string,
): { openAmountCent: number; openOverdue: boolean } {
  let openAmountCent = 0;
  let openOverdue = false;

  for (const invoice of invoices) {
    const gross = sum(invoice.lines, 'grossAmount');
    const state = paymentStateFrom(invoice, gross, todayDay);
    if (state !== 'open' && state !== 'overdue') continue;
    // Was schon gezahlt wurde, ist nicht mehr offen — auch wenn der Rest es
    // noch ist.
    openAmountCent += gross - (decimalAsCent(invoice.paidAmount) ?? 0);
    if (state === 'overdue') openOverdue = true;
  }

  return { openAmountCent, openOverdue };
}

/**
 * MONATLICH GEHT NUR PER LASTSCHRIFT — die Regel der Webseite, serverseitig.
 *
 * „Halbjährlich und jährlich per Überweisung oder Lastschrift, monatlich per
 * Lastschrift" (Preis- und Zahlungsbedingungen des Produkts). Zwölf einzelne Überweisungen im Jahr sind für
 * beide Seiten Aufwand ohne Gegenwert.
 *
 * SIE GREIFT NUR, WENN BEIDE ANGABEN DASTEHEN. Eine Organisation in der
 * Anfrage hat oft noch keine von beiden, und ein halb ausgefüllter Vertrag
 * ist kein Fehler — er ist der Normalfall am Anfang. Verlangt wird nur, dass
 * die beiden Angaben zueinander passen, sobald es sie gibt.
 */
export function checkPaymentPairing(
  way: PaymentInterval | null | undefined,
  kind: PaymentMethod | null | undefined,
): void {
  if (way === 'monthly' && kind === 'bank_transfer') {
    throw new MonthlyOnlyDirectDebitError();
  }
}

/** Der Eindeutigkeitsindex der Kontaktadresse schlug zu (Wettlauf nach `assertContactEmailFree`): wie „vergeben“. */
const contactEmailTaken = (error: unknown): never => {
  throw isContactEmailConflict(error) ? new ContactEmailTakenError() : error;
};

@Injectable()
export class CompanyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    /** Verteilt jede Änderung der Verwaltung an die Instanzen; ohne ihn (Prüfläufe) bleibt es bei der Organisation. */
    @Optional() private readonly organisation?: OrganisationSyncService,
    @Optional() private readonly contactEmail?: ContactEmailService,
  ) {}

  /** Eine Kontaktadresse gehört zu genau einer Organisation (Blind-Index); die Verwaltung darf keine doppelte setzen. */
  private async assertContactEmailFree(email: string | null | undefined, exceptCompanyId?: string): Promise<void> {
    const address = (email ?? '').trim();
    if (address !== '' && this.contactEmail !== undefined && (await this.contactEmail.isTaken(address, exceptCompanyId))) {
      throw new ContactEmailTakenError();
    }
  }

  /** Nach einer Änderung durch die Verwaltung: Metadaten setzen und alle Instanzen der Organisation versorgen. */
  private async distribute(id: string, actor: Actor): Promise<void> {
    await this.organisation?.companyChanged(id, { actor: { name: actor.name, role: 'admin' } });
  }

  private searchCache: {
    fingerprint: string;
    builtAt: number;
    entries: CompanySearchEntry[];
  } | null = null;

  /**
   * Organisations-Cache fuer Suche und Sortierung. Die Felder sind
   * verschluesselt, die Datenbank kann weder filtern noch sortieren; deshalb
   * liegt die entschluesselte, nach Name sortierte Kurzliste im Speicher.
   *
   * Ungueltig wird er ueber einen unverschluesselten Fingerabdruck aus
   * Zeilenzahl und juengster Aenderung (`updatedAt`) — das deckt jeden
   * Schreibweg ab, auch fremde Dienste. Zusaetzlich verfaellt er nach einer
   * Minute. Gedacht fuer Hunderte bis wenige Tausend Organisationen.
   */
  private async searchIndex(): Promise<CompanySearchEntry[]> {
    // Der Status steckt in den Abos: Auch deren Zahl und letzte Änderung gehören
    // in den Fingerabdruck, sonst bliebe ein Phasenwechsel eine Minute unsichtbar.
    const [agg, subs] = await Promise.all([
      this.prisma.company.aggregate({ _count: { _all: true }, _max: { updatedAt: true } }),
      this.prisma.subscription.aggregate({ _count: { _all: true }, _max: { updatedAt: true } }),
    ]);
    const fingerprint =
      `${agg._count._all}:${agg._max.updatedAt?.getTime() ?? 0}:` +
      `${subs._count._all}:${subs._max.updatedAt?.getTime() ?? 0}`;
    const cached = this.searchCache;
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      Date.now() - cached.builtAt < SEARCH_CACHE_TTL_MS
    ) {
      return cached.entries;
    }
    // NACHSICHTIG gelesen: ein beschaedigter Wert (veraenderter Chiffretext)
    // darf nicht die ganze Liste in einen 500 verwandeln. Die Zeile bleibt
    // sichtbar, damit man sie findet und aus der Sicherung pruefen kann.
    const rows = await readLenient(() =>
      this.prisma.company.findMany({
        select: {
          id: true,
          name: true,
          city: true,
          contactName: true,
          contactEmail: true,
          subscriptions: { select: { phase: true } },
        },
      }),
    );
    const entries = rows
      .map((r) => ({
        id: r.id,
        name: r.name ?? UNREADABLE_NAME,
        status: derivedStatus(r.subscriptions),
        haystack: [r.name, r.contactName, r.contactEmail, r.city].map((v) =>
          (v ?? '').toLowerCase(),
        ),
      }))
      .sort(
        (x, y) =>
          x.name.localeCompare(y.name, 'de') || (x.id < y.id ? -1 : 1),
      );
    this.searchCache = { fingerprint, builtAt: Date.now(), entries };
    return entries;
  }

  /**
   * Liste mit Statusfilter und Freitextsuche über Name, Ansprechpartnerin,
   * deren E-Mail und Ort — ohne Beachtung der Groß-/Kleinschreibung.
   */
  async list(filter: CompanyListDto): Promise<{
    companies: CompanyShort[];
    total: number;
    page: number;
    perPage: number;
    /**
     * Menge je Status — die Zahlen der Filterchips. Sie beachten die SUCHE,
     * aber nicht den Statusfilter.
     */
    countPerStatus: Record<SubscriptionPhase, number>;
  }> {
    const page = filter.page ?? 1;
    const perPage = filter.perPage ?? PER_PAGE_DEFAULT;
    const search = filter.search?.trim();

    // ZWEI Mengen, und der Unterschied ist wesentlich: `matches` ist die Liste
    // nach Suche UND Statusfilter, `searched` zaehlt die Chips. Zaehlte man die
    // Chips mit dem Statusfilter, zeigte jeder Chip ausser dem gewaehlten eine
    // Null — die Leiste waere genau dann nutzlos, wenn man sie braucht.
    //
    // Name, Kontakt und Ort sind verschluesselt: Suche und Sortierung laufen im
    // Speicher ueber den Organisations-Cache, erst die Seite wird nachgeladen.
    const index = await this.searchIndex();
    const needle = search ? search.toLowerCase() : null;
    const searched = needle
      ? index.filter((e) => e.haystack.some((h) => h.includes(needle)))
      : index;
    const countPerStatus: Partial<Record<SubscriptionPhase, number>> = {};
    for (const e of searched) {
      countPerStatus[e.status] = (countPerStatus[e.status] ?? 0) + 1;
    }
    const statuses = filter.status && filter.status.length > 0 ? filter.status : null;
    const matches = statuses
      ? searched.filter((e) => statuses.includes(e.status))
      : searched;
    const total = matches.length;
    const pageIds = matches
      .slice((page - 1) * perPage, page * perPage)
      .map((e) => e.id);

    // EINMAL je Abfrage, nicht je Zeile: Sonst koennte eine Liste, die ueber
    // Mitternacht gerendert wird, zwei verschiedene „heute" benutzen.
    const todayDay = today();

    const fetched = await readLenient(() =>
      this.prisma.company.findMany({
        where: { id: { in: pageIds } },
        select: SHORT_SELECT,
      }),
    );
    const byId = new Map(fetched.map((r) => [r.id, r]));
    const rows = pageIds.flatMap((rowId) => {
      const row = byId.get(rowId);
      return row ? [row] : [];
    });

    return {
      companies: rows.map((row) => ({
        id: row.id,
        name: row.name ?? UNREADABLE_NAME,
        status: derivedStatus(
          row.subscriptions.map((s) => ({ phase: s.phase })),
        ),
        city: row.city,
        contactName: row.contactName,
        contactEmail: row.contactEmail,
        lastStatusChangeAt: dayOrNull(
          lastChange(row.subscriptions.map((s) => ({ lastPhaseChangeAt: s.lastPhaseChangeAt }))),
        ),
        createdAt: row.createdAt.toISOString(),
        // Mehrere Instanzen: die aktivste zählt (UI 2.0: eine Spalte je App).
        instanceStatus:
          INSTANCE_RANK.find((st) => row.subscriptions.some((s) => s.instance?.status === st)) ?? null,
        ...openState(row.invoices, todayDay),
      })),
      total,
      page,
      perPage,
      countPerStatus: countPerStatus as Record<SubscriptionPhase, number>,
    };
  }

  async detail(id: string): Promise<CompanyResponse> {
    const row = await this.prisma.company.findUnique({ where: { id }, include: COMPANY_INCLUDE });
    if (!row) throw new CompanyNotFoundError();
    return asResponse({
      ...row,
      subscriptions: await withTierLabels(this.prisma, row.subscriptions),
    } as CompanyRow);
  }

  /** Die Anfragen über die Webseite, älteste zuerst. */
  async inquiries(id: string): Promise<InquiriesResponse> {
    const present = await this.prisma.company.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!present) throw new CompanyNotFoundError();
    const rows = await this.prisma.inquiry.findMany({
      where: { companyId: id },
      orderBy: { receivedAt: 'asc' },
      select: { kind: true, outcome: true, receivedAt: true },
    });
    return {
      inquiries: rows.map((z) => ({
        kind: z.kind,
        outcome: z.outcome,
        receivedAt: z.receivedAt.toISOString(),
      })),
    };
  }

  async create(
    dto: CompanyCreateDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<CompanyResponse> {
    await this.assertContactEmailFree(dto.contactEmail);
    const row = await this.prisma.$transaction(async (tx) => {
      const created = await tx.company.create({
        data: createAfterPrisma(dto),
        include: COMPANY_INCLUDE,
      });
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyCreated,
          objectType: 'Company',
          objectId: created.id,
          beforeValue: null,
          afterValue: asResponse(created as CompanyRow),
          ...source,
        },
        tx,
      );
      return created;
    }).catch(contactEmailTaken);
    return asResponse(row as CompanyRow);
  }

  /**
   * Ändert Stammdaten. NICHT den Status und NICHT die Ansprechpartnerin — für
   * beides gibt es eigene Endpunkte, weil beides eine systemerzeugte Notiz
   * nach sich zieht. Wäre es hier mit erlaubt, ließe sich die Notizpflicht
   * schlicht umgehen.
   *
   * Lesen und Schreiben stecken in EINER Transaktion mit Zeilensperre: sonst
   * könnte der Audit-Eintrag ein „vorher" behaupten, das zum Zeitpunkt des
   * Schreibens längst nicht mehr galt.
   */
  async update(
    id: string,
    dto: CompanyUpdateDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<CompanyResponse> {
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${id} FOR UPDATE`;
      const before = await tx.company.findUnique({ where: { id }, include: COMPANY_INCLUDE });
      if (!before) throw new CompanyNotFoundError();

      // GEPRÜFT WIRD GEGEN DEN ZUSTAND NACH DER ÄNDERUNG: Der Rhythmus steht an
      // den Abos, die Zahlungsart hier. Hat irgendein Abo `monthly`, darf die
      // Zahlungsart nicht auf Überweisung wechseln (die Gegenrichtung prüft
      // `SubscriptionService`).
      checkPaymentPairing(
        before.subscriptions.some((s) => s.paymentInterval === 'monthly') ? 'monthly' : null,
        dto.paymentMethod ?? before.paymentMethod,
      );

      const after = await tx.company.update({
        where: { id },
        data: masterDataAfterPrisma(dto),
        include: COMPANY_INCLUDE,
      });

      const { old, newValue } = differences(
        asResponse(before as CompanyRow),
        asResponse(after as CompanyRow),
      );
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyUpdated,
          objectType: 'Company',
          objectId: id,
          beforeValue: old,
          afterValue: newValue,
          ...source,
        },
        tx,
      );
      return after;
    });
    await this.distribute(id, actor);
    return asResponse(row as CompanyRow);
  }

  // --- Zahlungsdaten (hinter dem ZweitfaktorGuard) ------------------------

  /**
   * Zeigt die Zahlungsdaten — und hält den Zugriff im Nachweis fest.
   *
   * Dass hier auch das LESEN protokolliert wird, ist kein Übereifer: Bei einer
   * Bankverbindung ist der Zugriff selbst die Handlung, nach der später
   * gefragt wird ([W4]).
   */
  async paymentDetails(
    id: string,
    actor: Actor,
    source: InquirySource,
  ): Promise<PaymentDetailsResponse> {
    const row = await this.prisma.company.findUnique({
      where: { id },
      select: {
        id: true,
        iban: true,
        sepaMandateReference: true,
        sepaMandateDate: true,
      },
    });
    if (!row) throw new CompanyNotFoundError();

    await this.audit.log({
      userId: actor.userId,
      actor: actor.name,
      action: AUDIT_ACTION.companyPaymentDetailsRead,
      objectType: 'Company',
      objectId: id,
      // Kein Wert, nur die Tatsache: Der Nachweis soll die Bankverbindung
      // nicht ein zweites Mal speichern.
      afterValue: { viewed: true },
      ...source,
    });
    return asPaymentDetails(row);
  }

  /** Setzt oder leert Zahlungsdaten. Nur über den geschützten Endpunkt. */
  async paymentDetailsSet(
    id: string,
    dto: PaymentDetailsDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<PaymentDetailsResponse> {
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${id} FOR UPDATE`;
      const before = await tx.company.findUnique({
        where: { id },
        select: {
          iban: true,
          sepaMandateReference: true,
          sepaMandateDate: true,
        },
      });
      if (!before) throw new CompanyNotFoundError();

      const after = await tx.company.update({
        where: { id },
        data: {
          ...(dto.iban !== undefined ? { iban: dto.iban || null } : {}),
          ...(dto.sepaMandateReference !== undefined
            ? { sepaMandateReference: dto.sepaMandateReference || null }
            : {}),
          ...(dto.sepaMandateDate !== undefined
            ? {
                sepaMandateDate: dto.sepaMandateDate
                  ? toDate(dto.sepaMandateDate)
                  : null,
              }
            : {}),
        },
        select: {
          id: true,
          iban: true,
          sepaMandateReference: true,
          sepaMandateDate: true,
        },
      });

      // Welche Felder sich geändert haben, nicht womit: Die Werte fängt
      // ohnehin die Sperrliste des Audit-Logs ab ([W3]); hier stehen sie
      // deshalb gar nicht erst.
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyPaymentDetailsUpdated,
          objectType: 'Company',
          objectId: id,
          afterValue: { changedFields: Object.keys(dto).filter(isDataField) },
          ...source,
        },
        tx,
      );
      return after;
    });
    await this.distribute(id, actor);
    return asPaymentDetails(row);
  }

  // --- Kontaktdaten löschen (R4: von Hand, nie automatisch) ---------------

  /**
   * Löscht die Kontaktdaten einer Organisation — der einzige Weg, hier
   * personenbezogene Daten wieder loszuwerden ([W4]).
   *
   * Vorher gab es ihn NICHT: kein `DELETE`, die Ansprechpartnerin-Felder
   * ausserhalb des PATCH-DTO, der Name serverseitig `@IsNotEmpty`. Zugleich
   * standen dieselben Kontaktdaten wörtlich in unlöschbaren Systemnotizen. Die
   * Löschung nach 24 Monaten, die das Dashboard vorschlägt, war damit technisch
   * nicht durchführbar — und ein Löschverlangen nach Art. 17 DSGVO ebenso
   * wenig.
   *
   * ANONYMISIEREN, NICHT LÖSCHEN: Der Datensatz bleibt stehen, weil Notizen
   * und Nachweise an ihm hängen (`onDelete: Restrict`) und der Statusverlauf
   * seinen Wert behält. Entfernt wird alles, was eine Person bezeichnet.
   *
   * Drei Schritte in EINER Transaktion:
   * 1. Kontaktfelder der Organisation räumen, Name durch einen Platzhalter
   *    ersetzen (`name` ist nicht nullbar).
   * 2. Notizen, die NICHT vom System verfasst sind, löschen — dort steht
   *    Freitext, auch der übermittelte aus dem Formular.
   * 3. Systemnotizen, die Namen tragen (Wechsel der Ansprechpartnerin),
   *    umschreiben. Die übrigen Systemnotizen nennen nur Status und Datum.
   */
  async contactDataDelete(
    id: string,
    confirmation: string,
    actor: Actor,
    source: InquirySource,
    outer?: Prisma.TransactionClient,
  ): Promise<{
    cleanedUpFields: string[];
    deletedNotes: number;
    rewrittenNotes: number;
    /** Anonymisierte Versandzeilen. */
    cleanedUpSendRows: number;
  }> {
    const day = today();
    // `outer`: die Löschung archivierter Instanzen führt den Schritt in ihrer eigenen Transaktion aus.
    const work = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${id} FOR UPDATE`;
      const before = await tx.company.findUnique({ where: { id } });
      if (!before) throw new CompanyNotFoundError();
      if (confirmation.trim() !== before.name.trim()) {
        throw new ConfirmationMatchesNotError();
      }
      // Von Hand nur ohne laufende Instanz mit Abgleich (Vertrag 2): sonst schriebe der nächste Lauf die Daten zurück.
      // Der Weg über die Löschung nach 14 Tagen (`outer`) kommt erst, wenn die Instanzen gelöscht sind.
      if (outer === undefined) {
        const syncing = await tx.organisationSync.count({
          where: { instance: { is: { deletedAt: null, status: { in: ['active', 'paused'] }, subscription: { companyId: id } } } },
        });
        if (syncing > 0) throw new ContactDataDeleteBlockedError();
      }

      const cleanedUpFields = ContactFields.filter(
        (field) => (before as unknown as Record<string, unknown>)[field] !== null,
      );

      await tx.company.update({
        where: { id },
        data: {
          ...Object.fromEntries(ContactFields.map((field) => [field, null])),
          name: `${NAME_AFTER_DELETION} (${dayReadable(day)})`,
          // Wer zuletzt geändert hat, ist eine Person: auch das wird geräumt.
          organisationChangedByName: null,
          organisationChangedByRole: null,
        },
      });
      // Der Abgleichsstand (`lastSent`) trägt die Werte aller Felder, offene Adressanträge die neue Adresse: beides gehört zur
      // Löschung, in derselben Transaktion.
      // Einzeln über die id: Die Feldverschlüsselung erlaubt `updateMany` auf verschlüsselten Feldern nicht.
      const syncRows = await tx.organisationSync.findMany({ where: { instance: { is: { subscription: { companyId: id } } } }, select: { id: true } });
      for (const syncRow of syncRows) await tx.organisationSync.update({ where: { id: syncRow.id }, data: { lastSent: Prisma.DbNull } });
      await tx.emailConfirmation.deleteMany({ where: { companyId: id } });

      const { count: deletedNotes } = await tx.note.deleteMany({
        where: { companyId: id, bySystem: false },
      });

      const withNames = await tx.note.findMany({
        where: { companyId: id, bySystem: true },
        select: { id: true, text: true },
      });
      let rewrittenNotes = 0;
      for (const note of withNames) {
        const sync = note.text.startsWith(SYNC_NOTE_PREFIX);
        if (!sync && !note.text.startsWith('Ansprechpartnerin ')) continue;
        await tx.note.update({
          where: { id: note.id },
          data: {
            text: sync
              ? `${SYNC_NOTE_PREFIX}der Organisationsdaten — überschriebene Werte bei der Kontaktdatenlöschung entfernt, ${dayReadable(day)}`
              : 'Ansprechpartnerin gewechselt — Namen bei der ' +
                `Kontaktdatenlöschung entfernt, ${dayReadable(day)}`,
          },
        });
        rewrittenNotes += 1;
      }

      // VERSANDZEILEN werden ANONYMISIERT, nicht gelöscht: Die Zeile belegt, DASS etwas hinausging (ein Nachweis, der zur
      // Rechnung gehört); Adresse und Wortlaut bezeichnen die Person und werden ersetzt. Einzeln je Zeile: die
      // Verschlüsselung braucht die Zeilen-id (AAD), ein updateMany ohne id wäre dort nicht möglich.
      const sendRows = await tx.mailDelivery.findMany({ where: { companyId: id }, select: { id: true } });
      for (const sendRow of sendRows) {
        await tx.mailDelivery.update({
          where: { id: sendRow.id },
          data: {
            recipientAddress: ADDRESS_AFTER_DELETION,
            contentSnapshot: `Wortlaut bei der Kontaktdatenlöschung entfernt, ${dayReadable(day)}`,
            // Auch die HTML-Fassung trägt den Namen. Der Blind-Index der Adresse (`recipientIdx`) wird beim Schreiben der
            // Platzhalteradresse von der Verschlüsselungsschicht neu berechnet und verrät die alte Adresse nicht mehr.
            contentSnapshotHtml: null,
          },
        });
      }
      const cleanedUpSendRows = sendRows.length;

      await writeSystemNote(
        tx,
        id,
        `Kontaktdaten gelöscht, ${dayReadable(day)}`,
        day,
      );

      // NUR DIE FELDNAMEN, niemals die Werte: Das Audit-Log hat keinen
      // Löschweg. Stünden die Daten hier, wäre die Löschung eine Behauptung.
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyContactDataDeleted,
          objectType: 'Company',
          objectId: id,
          beforeValue: { cleanedUpFields },
          afterValue: {
            deletedNotes,
            rewrittenNotes,
            cleanedUpSendRows,
            day,
          },
          ...source,
        },
        tx,
      );

      return {
        cleanedUpFields,
        deletedNotes,
        rewrittenNotes,
        cleanedUpSendRows,
      };
    };
    return outer ? work(outer) : this.prisma.$transaction(work);
  }

  // --- Organisation vollständig löschen (R4: von Hand, nie automatisch) ----

  /**
   * ========================================================================
   * DIE ORGANISATION GANZ ENTFERNEN — der einzige Weg, auf dem in diesem
   * System ein Stammdatensatz verschwindet.
   * ========================================================================
   *
   * WOFÜR ES IHN GIBT. Jede Anfrage über das öffentliche Formular legt eine
   * Organisation an, jede Demo-Nutzung auch. Ohne diesen Weg sammelt sich
   * jeder Probelauf für immer im Register — und ein Register, in dem niemand
   * mehr die echten Kunden von den verworfenen Versuchen unterscheidet, ist
   * keines mehr.
   *
   * WIE ER SICH VON `contactDataDelete` UNTERSCHEIDET. Dort bleibt der
   * Datensatz stehen und wird anonymisiert, weil Belege an ihm hängen. Hier
   * gibt es diese Belege gerade NICHT — und wo nichts zu tragen ist, muss
   * auch kein Träger bleiben. Die Prüfung darauf ist die ganze Sicherung
   * dieses Weges, deshalb steht sie in derselben Transaktion wie die Löschung
   * und hinter `FOR UPDATE`: Zwischen „ist unbelastet" und „ist weg" darf
   * keine Rechnung und keine Instanz entstehen.
   *
   * WAS BLOCKIERT — und was ausdrücklich nicht:
   *
   * - INSTANZ (auch eine archivierte): blockiert. Nach R1 wird eine Instanz
   *   nie gelöscht; sie bliebe als Zeile ohne Organisation zurück.
   * - RECHNUNGEN: blockieren, auch der Entwurf. Nach R2 ist eine Rechnung
   *   unveränderlich, und schon der Entwurf trägt einen Empfängerschnappschuss.
   *   Wer ihn loswerden will, hat dafür `DELETE /invoices/:id/entwurf`.
   * - VERSANDZEILEN: blockieren NICHT, sie werden mitgelöscht. Der
   *   öffentliche Anfrageweg legt bei JEDER Anfrage eine `MailDelivery`-Zeile
   *   an (`public.service.ts`, Bestätigungsmail). Blockierte sie, wäre
   *   genau der Fall nicht löschbar, für den es diesen Weg gibt —
   *   „Organisation nach Anfrage und Demo-Nutzung".
   *
   * WAS DAS AUDIT-LOG BEHÄLT — UND WAS NICHT. Der Eintrag bleibt; er ist die
   * einzige Spur, die diese Organisation je gegeben hat, und R6 kennt keinen
   * Löschweg. Er nennt den Namen aber NICHT: `saeubereFuerAudit` schwärzt
   * jedes Feld, dessen Name auf eine Person deuten könnte, und `name` steht
   * auf dieser Liste.
   *
   * Beim ersten Entwurf stand er hier drin, mit der Begründung „sonst ist das
   * Protokoll wertlos". Der Test hat ihn als «entfernt» zurückgegeben, und
   * die Schwärzung hat recht: Der Sinn der Löschung ist, dass die Angaben
   * verschwinden. Ein Protokolleintrag, der sie behält, macht sie zunichte —
   * und er hat keinen Löschweg, an dem sich das später korrigieren ließe.
   *
   * Was R6 braucht, steht ohnehin da: WER (eigene Spalte, wird nicht
   * gesäubert), WANN, WELCHES Objekt (die Kennung), und WIE VIEL daran hing.
   * Der Name geht als Rückgabewert an die Oberfläche, damit die Bestätigung
   * ihn nennen kann — dort ist er flüchtig.
   */
  async completeDelete(
    id: string,
    confirmation: string,
    actor: Actor,
    source: InquirySource,
    outer?: Prisma.TransactionClient,
  ): Promise<{
    name: string;
    deletedNotes: number;
    deletedPreviews: number;
    deletedSendRows: number;
  }> {
    const work = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${id} FOR UPDATE`;
      const before = await tx.company.findUnique({ where: { id }, include: COMPANY_INCLUDE });
      if (!before) throw new CompanyNotFoundError();
      if (confirmation.trim() !== before.name.trim()) {
        throw new ConfirmationMatchesNotError();
      }

      // ALLE HINDERNISSE AUF EINMAL, nicht das erste. Wer drei Anläufe
      // braucht, um zu erfahren, was alles im Weg steht, hört nach dem
      // zweiten auf.
      const [instance, invoices] = await Promise.all([
        tx.instance.count({ where: { subscription: { companyId: id } } }),
        tx.invoice.count({ where: { companyId: id } }),
      ]);
      const blockers: DeletionBlocker[] = [];
      if (instance > 0) blockers.push('instance');
      if (invoices > 0) blockers.push('invoices');
      if (blockers.length > 0) {
        throw new CompanyNotDeletableError(blockers);
      }

      // REIHENFOLGE IST PFLICHT, nicht Geschmack: Jede Fremdschlüsselzeile
      // steht auf `onDelete: Restrict`. Die Organisation geht zuletzt.
      const { count: deletedNotes } = await tx.note.deleteMany({
        where: { companyId: id },
      });
      const { count: deletedPreviews } = await tx.instancePreview.deleteMany({
        where: { subscription: { companyId: id } },
      });
      // Ohne Instanz (oben geprüft) und ohne Vorschau hängt nichts mehr am Abo.
      await tx.subscription.deleteMany({ where: { companyId: id } });
      const { count: deletedSendRows } = await tx.mailDelivery.deleteMany(
        { where: { companyId: id } },
      );

      await tx.company.delete({ where: { id } });

      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyDeleted,
          objectType: 'Company',
          objectId: id,
          // KEIN `name` — er würde ohnehin als «entfernt» ankommen, und ihn
          // hinzuschreiben täuschte einen Inhalt vor, den der Eintrag nicht
          // hat. Die Kennung steht in `objectId`.
          beforeValue: {
            status: derivedStatus(before.subscriptions),
            createdAt: dayOrNull(before.createdAt),
          },
          afterValue: {
            deletedNotes,
            deletedPreviews,
            deletedSendRows,
            day: today(),
          },
          ...source,
        },
        tx,
      );

      return {
        name: before.name,
        deletedNotes,
        deletedPreviews,
        deletedSendRows,
      };
    };
    return outer ? work(outer) : this.prisma.$transaction(work);
  }

  /**
   * Wechsel der Ansprechpartnerin: der Datensatz wird ERSETZT, nicht ergänzt.
   *
   * Nicht mitgeschickte Felder werden geleert. Sonst blieben Telefonnummer
   * oder Funktion der Vorgängerin am Datensatz der Nachfolgerin stehen — eine
   * falsche Angabe, die niemand mehr als solche erkennt.
   *
   * Dabei entsteht die Notiz „Ansprechpartnerin gewechselt: Anna Berg → Tim
   * Roth, 12.03.2027". Lesen und Schreiben liegen in einer Transaktion mit
   * Zeilensperre, damit der Wortlaut der Notiz zum tatsächlich ersetzten
   * Datensatz passt und nicht zu einem, der zwischenzeitlich schon weg war.
   */
  async contactPersonChange(
    id: string,
    dto: ContactPersonChangeDto,
    actor: Actor,
    source: InquirySource,
  ): Promise<CompanyResponse> {
    const day = today();
    await this.assertContactEmailFree(dto.email, id);
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${id} FOR UPDATE`;
      const before = await tx.company.findUnique({
        where: { id },
        select: {
          contactName: true,
          contactEmail: true,
          contactPhone: true,
          contactRole: true,
        },
      });
      if (!before) throw new CompanyNotFoundError();

      const after = await tx.company.update({
        where: { id },
        data: {
          contactName: dto.name,
          contactEmail: dto.email ?? null,
          contactPhone: dto.phone ?? null,
          contactRole: dto.functionValue ?? null,
        },
        include: COMPANY_INCLUDE,
      });

      await writeSystemNote(
        tx,
        id,
        changeText(before.contactName, dto.name, day),
        day,
      );
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.companyContactPersonChanged,
          objectType: 'Company',
          objectId: id,
          beforeValue: before,
          afterValue: {
            contactName: after.contactName,
            contactEmail: after.contactEmail,
            contactPhone: after.contactPhone,
            contactRole: after.contactRole,
          },
          ...source,
        },
        tx,
      );
      return { after, previousEmail: before.contactEmail };
    }).catch(contactEmailTaken);
    const { after, previousEmail } = row;
    // Eine Änderung der Verwaltung gilt als bestätigt; die bisherige Adresse bekommt trotzdem einen Hinweis.
    if (after.contactEmail !== null && (previousEmail ?? '').trim().toLowerCase() !== after.contactEmail.trim().toLowerCase()) {
      await this.contactEmail?.adminChanged(id, previousEmail, after.contactEmail, after.name, actor);
    }
    await this.distribute(id, actor);
    return asResponse(after as CompanyRow);
  }
}

/**
 * Wortlaut der Notiz beim Wechsel der Ansprechpartnerin.
 *
 * Gab es vorher keine, ist es kein Wechsel — dann steht dort „Ansprechpartnerin
 * gesetzt: Tim Roth, 12.03.2027". „(keine) → Tim Roth" wäre wörtlicher, aber
 * es behauptet einen Vorgang, den es nicht gab.
 */
export function changeText(
  before: string | null,
  after: string,
  day: string,
): string {
  if (before === null || before.trim() === '') {
    return `Ansprechpartnerin gesetzt: ${after}, ${dayReadable(day)}`;
  }
  return `Ansprechpartnerin gewechselt: ${before} → ${after}, ${dayReadable(day)}`;
}

/** Nur die tatsächlich geänderten Felder — das ist das Vorher/Nachher aus R6. */
export function differences(
  before: CompanyResponse,
  after: CompanyResponse,
): { old: Record<string, unknown>; newValue: Record<string, unknown> } {
  const old: Record<string, unknown> = {};
  const newValue: Record<string, unknown> = {};
  const beforeRaw = before as unknown as Record<string, unknown>;
  const afterRaw = after as unknown as Record<string, unknown>;
  for (const field of Object.keys(afterRaw)) {
    // Der technische Zeitstempel ändert sich bei jedem Speichern und sagt
    // über die Änderung selbst nichts aus.
    if (field === 'updatedAt' || field === 'subscriptions') continue;
    if (beforeRaw[field] !== afterRaw[field]) {
      old[field] = beforeRaw[field];
      newValue[field] = afterRaw[field];
    }
  }
  return { old, newValue };
}

/**
 * Felder, die eine PERSON bezeichnen und bei der Kontaktdatenlöschung geräumt
 * werden. `name` steht nicht dabei: er ist nicht nullbar und wird durch einen
 * Platzhalter ersetzt.
 */
export const ContactFields = [
  'contactName',
  'contactEmail',
  'contactPhone',
  'contactRole',
  'deputyName',
  'deputyEmail',
  'deputyPhone',
  'deputyRole',
  'street',
  'houseNumber',
  'postalCode',
  'city',
  'website',
  'billingName',
  'billingStreet',
  'billingHouseNumber',
  'billingPostalCode',
  'billingCity',
  'billingEmail',
  'iban',
  'bic',
  'accountHolder',
  'sepaMandateReference',
  'sepaMandateText',
  'sepaMandateIp',
  'sepaMandateDate',
  'sepaMandateGrantedAt',
  'notes',
] as const;

/** Was anstelle des Namens stehenbleibt. */
export const NAME_AFTER_DELETION = 'Kontaktdaten gelöscht';

/**
 * Was anstelle der Empfaengeradresse in einer Versandzeile stehenbleibt.
 *
 * `.invalid` ist die von RFC 2606 dafuer reservierte Endung: Sie kann nie
 * jemandem gehoeren, und eine Mail dorthin kann nie ankommen.
 */
export const ADDRESS_AFTER_DELETION = 'geloescht@invalid';

/** Ist das ein Datenfeld der Zahlungsdaten — und nicht der Nachweis? */
function isDataField(field: string): boolean {
  return field !== 'currentPassword' && field !== 'totpCode';
}
