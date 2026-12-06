import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { AppsService } from '../apps/apps.service';
import { ManifestService } from '../manifest/manifest.service';
import type { AppManifest } from '../manifest/manifest.types';
import type { AppBillingManifest } from '../manifest/sections/billing';
import { PrismaService } from '../prisma/prisma.service';
import { PriceConfigurationInvalidError, PriceListMissingError } from './invoice.errors';
import type { PriceTier, PriceTable } from './pricing.types';

/**
 * Die Preistafel — Quelle: das App-Manifest (`billing.tiers`), sonst neutrale
 * Vorgaben; danach die Datenbank (siehe Klasse). Eine unbrauchbare Tafel im
 * Manifest oder in der Datenbank wirft, statt still auf Vorgaben zurückzufallen:
 * Sonst stünde auf der Rechnung ein anderer Betrag als vereinbart, und das fiele
 * erst auf, wenn die Kundin anruft. Der Start bricht deshalb ab.
 */

/**
 * Neutrale Netto-Vorgaben, wenn das App-Manifest keine Stufen nennt.
 *
 * Der Jahrespreis ist als ELF MONATSRATEN definiert (10 × 11 = 110 usw.),
 * das Halbjahr knapp unter sechs Monatsraten. `pricing.spec.ts` prüft das nach — damit
 * eine spätere Preisänderung nicht versehentlich nur eine der Zahlen anfasst.
 */
export const PRICE_PRESETS: PriceTable = {
  taxRate: 19,
  averageDays: 90,
  paymentDueDays: 14,
  tiers: [
    {
      key: 'stufe1',
      label: 'Stufe 1 (bis 10 aktive Personen)',
      maxPersons: 10,
      monthlyCent: 1_000,
      halfYearlyCent: 5_900,
      yearlyCent: 11_000,
      setupCent: 5_000,
    },
    {
      key: 'stufe2',
      label: 'Stufe 2 (11 bis 30 aktive Personen)',
      maxPersons: 30,
      monthlyCent: 2_000,
      halfYearlyCent: 11_900,
      yearlyCent: 22_000,
      setupCent: 5_000,
    },
    {
      key: 'stufe3',
      label: 'Stufe 3 (ab 31 aktiven Personen)',
      maxPersons: null,
      monthlyCent: 3_000,
      halfYearlyCent: 17_900,
      yearlyCent: 33_000,
      setupCent: 5_000,
    },
  ],
};

/**
 * Preistafel aus dem Abschnitt `billing` eines App-Manifests; `null`, wenn dort keine
 * Stufen stehen. Fehlende Preisfelder einer Stufe werden aus `priceCents`
 * abgeleitet (Halbjahr = 5,5 Monatsraten, Jahr = 11 Monatsraten).
 */
export function priceTableFromManifest(billing: AppBillingManifest): PriceTable | null {
  if (billing.tiers.length === 0) return null;
  return {
    tiers: billing.tiers.map((t) => {
      const month = t.monthlyCents ?? t.priceCents;
      return {
        key: t.key,
        label: t.label,
        maxPersons: t.maxPersons,
        monthlyCent: month,
        halfYearlyCent: t.halfYearlyCents ?? Math.round(month * 5.5),
        yearlyCent: t.yearlyCents ?? month * 11,
        setupCent: t.setupCents ?? 0,
      };
    }),
    taxRate: billing.taxRatePercent ?? PRICE_PRESETS.taxRate,
    averageDays: billing.averageDays ?? PRICE_PRESETS.averageDays,
    paymentDueDays: billing.paymentTermDays ?? PRICE_PRESETS.paymentDueDays,
  };
}

/**
 * Prüft eine Preistafel auf die Eigenschaften, ohne die sie falsche Rechnungen
 * erzeugen würde. Gibt die Liste der Beanstandungen zurück; leer heißt: in
 * Ordnung.
 *
 * Bewusst als freie Funktion und nicht als Methode: so lässt sie sich ohne
 * NestJS-Kontext prüfen, und der Test kann jede einzelne Regel einzeln
 * verletzen.
 */
export function issues(table: PriceTable): string[] {
  const error: string[] = [];

  if (!Array.isArray(table.tiers) || table.tiers.length === 0) {
    error.push('Es muss mindestens eine Preisstufe geben.');
    return error;
  }

  const key = new Set<string>();
  table.tiers.forEach((tier, index) => {
    const where = `Stufe ${index + 1}`;
    if (typeof tier.key !== 'string' || tier.key.trim() === '') {
      error.push(`${where}: schluessel fehlt.`);
    } else if (key.has(tier.key)) {
      error.push(`${where}: schluessel „${tier.key}" kommt doppelt vor.`);
    } else {
      key.add(tier.key);
    }
    if (typeof tier.label !== 'string' || tier.label.trim() === '') {
      error.push(`${where}: bezeichnung fehlt.`);
    }
    for (const field of [
      'monthlyCent',
      'halfYearlyCent',
      'yearlyCent',
      'setupCent',
    ] as const) {
      const value = tier[field];
      if (!Number.isInteger(value) || value < 0) {
        error.push(`${where}: ${field} muss eine ganze Zahl in Cent ab 0 sein.`);
      }
    }
    if (
      tier.maxPersons !== null &&
      (!Number.isInteger(tier.maxPersons) || tier.maxPersons < 1)
    ) {
      error.push(`${where}: maxPersons muss null oder eine ganze Zahl ab 1 sein.`);
    }
  });

  // DIE SCHWELLEN MÜSSEN STEIGEN, und die letzte muss offen sein. Sonst gäbe
  // es Personenzahlen, für die keine Stufe zuständig ist — und die Suche
  // fände stillschweigend gar keine oder die falsche.
  const open = table.tiers.filter((s) => s.maxPersons === null);
  if (open.length !== 1) {
    error.push(
      'Genau eine Stufe muss nach oben offen sein (maxPersons = null); ' +
        `gefunden: ${open.length}.`,
    );
  } else if (table.tiers[table.tiers.length - 1]?.maxPersons !== null) {
    error.push('Die nach oben offene Stufe muss die letzte sein.');
  }

  const closed = table.tiers
    .map((s) => s.maxPersons)
    .filter((value): value is number => value !== null);
  for (let i = 1; i < closed.length; i += 1) {
    const previous = closed[i - 1] as number;
    const current = closed[i] as number;
    if (current <= previous) {
      error.push(
        `Die Schwellen müssen streng steigen: ${current} folgt auf ${previous}.`,
      );
    }
  }

  return [...error, ...rateIssues(table)];
}

/** Steuersatz und Fristen einer Preistafel, unabhängig von ihren Stufen (eine Liste ohne aktive Stufe ist gültig). */
export function rateIssues(table: Omit<PriceTable, 'tiers'>): string[] {
  const error: string[] = [];
  if (!Number.isFinite(table.taxRate) || table.taxRate < 0) {
    error.push('steuersatz muss 0 oder größer sein.');
  }
  if (!Number.isInteger(table.averageDays) || table.averageDays < 1) {
    error.push('averageDays muss eine ganze Zahl ab 1 sein.');
  }
  if (!Number.isInteger(table.paymentDueDays) || table.paymentDueDays < 0) {
    error.push('paymentDueDays muss eine ganze Zahl ab 0 sein.');
  }
  return error;
}

/** Eine Stufe samt Archivstand, wie die Verwaltung sie in der DB führt. */
export interface StoredPriceTier extends PriceTier {
  archived: boolean;
}

/** Die Preisliste samt archivierter Stufen — die Sicht der Admin-Seite. */
export interface StoredPriceList extends PriceTable {
  currency: string;
  /** Alle Stufen, auch archivierte, in Anzeigereihenfolge. */
  allTiers: StoredPriceTier[];
  updatedAt: string | null;
}

/** Preistafel einer App im Zwischenspeicher: aktive Stufen und archivierte (nur zum Nachschlagen). */
interface AppPrices {
  table: PriceTable;
  archived: PriceTier[];
}

/**
 * Die Preistafeln — EINE JE APP.
 *
 * QUELLE UND VORRANG: Ist die Datenbank angebunden (`PrismaService`), gilt
 * die Preisliste dort — sie ist die Quelle, die die Betreiberin in der
 * Oberfläche pflegt. Hat eine App noch keine Preisliste, wird sie beim Start
 * EINMAL aus `billing` des App-Manifests (sonst den Vorgaben) befüllt;
 * danach hat das Manifest keinen Einfluss mehr, sonst überschriebe
 * ein Neustart die Eingaben der Betreiberin.
 *
 * `read()` bleibt SYNCHRON: Es liefert den Zwischenspeicher, der beim Start
 * und nach jedem Speichern aus der DB neu gelesen wird. So ändern sich weder
 * die Aufrufer (Rechnung, Aufgaben, Vorschlag) noch deren Tests. Ohne
 * `PrismaService` (reine Unit-Tests) gilt Manifest/Vorgaben.
 *
 * Ohne Angabe einer App gilt die Standard-App (die einzige aktive, bei
 * mehreren die erste nach Slug). Aufrufer mit App-Kontext (Abo, Rechnungsposten,
 * Stufenprüfung) übergeben die App; die Standard-App bleibt nur für Stellen
 * ohne App-Auswahl in der Oberfläche (UI 2.0: App-Auswahl).
 */
@Injectable()
export class PricingConfigService implements OnModuleInit {
  private readonly logger = new Logger(PricingConfigService.name);

  /** Zwischenspeicher je App-Id; leer = nicht geladen. */
  private readonly cache = new Map<string, AppPrices>();
  private defaultAppId: string | null = null;

  constructor(
    @Optional() private readonly manifest?: ManifestService,
    @Optional() private readonly prisma?: PrismaService,
    /** Stellt sicher, dass die App-Zeilen vor dem Befüllen gespiegelt sind. */
    @Optional() private readonly apps?: AppsService,
  ) {}

  /**
   * Einmal beim Start lesen (und ggf. fehlende Preislisten befüllen). Eine
   * kaputte Preistafel bricht den Start ab — dasselbe Verhalten wie bei einem
   * fehlenden `CONTROL_CONFIG_KEY`.
   */
  onModuleInit(): void | Promise<void> {
    // Der Wert wird nie gelesen oder ausgegeben: eine gesetzte, aber wirkungslose Preistafel wäre eine stille Fehlkonfiguration.
    if ((process.env['CONTROL_PRICE_TABLE'] ?? '') !== '') {
      throw new Error(
        'CONTROL_PRICE_TABLE wird seit 2.0 nicht mehr unterstützt und muss entfernt werden. ' +
          'Preise je App unter Einstellungen → Apps → Preise pflegen.',
      );
    }
    // Mit Datenbank asynchron (befüllen + laden); ohne Datenbank wie bisher
    // SYNCHRON, damit eine kaputte Tafel den Start unmittelbar abbricht.
    if (this.prisma) return this.initFromDatabase();
    const table = this.readFallback(this.manifest?.defaultApp);
    if (table === PRICE_PRESETS) {
      this.logger.log(
        'Das App-Manifest nennt keine Stufen (billing.tiers) — es gelten die neutralen Vorgaben.',
      );
    } else {
      this.logger.log(
        `Preistafel aus dem Manifest: ${table.tiers.length} Stufen.`,
      );
    }
  }

  private async initFromDatabase(): Promise<void> {
    await this.apps?.ready();
    const apps = await this.prisma!.app.findMany({
      where: { active: true },
      orderBy: { slug: 'asc' },
    });
    // Dieselbe Standard-App wie `ManifestService.defaultApp` (erste nach Slug im Manifest).
    const defaultSlug = this.manifest?.defaultApp?.product.slug;
    this.defaultAppId = (apps.find((a) => a.slug === defaultSlug) ?? apps[0])?.id ?? null;
    let seeded = 0;
    for (const app of apps) {
      if (await this.seedIfEmpty(app.id, this.manifest?.app(app.slug))) seeded += 1;
      await this.reload(app.id);
    }
    this.logger.log(
      `Preislisten aus der Datenbank: ${apps.length} App(s)` +
        (seeded > 0 ? `, ${seeded} einmalig aus App-Manifest/Vorgaben übernommen.` : '.'),
    );
  }

  /**
   * Die geltende Preistafel (aktive Stufen) der App. Mit Datenbank gibt es
   * KEINEN stillen Rückfall auf Vorgaben: Eine unbekannte oder inaktive App-Id
   * und eine fehlende Standard-App werfen, damit keine Rechnung mit
   * Vorgabepreisen entsteht. Nur ohne Datenbank (Unit-Tests) gelten Manifest/Vorgaben.
   */
  read(appId?: string): PriceTable {
    if (!this.prisma) return this.readFallback(this.manifest?.defaultApp);
    const id = appId ?? this.defaultAppId; // UI 2.0: App-Auswahl (ohne App gilt die Standard-App)
    const hit = id !== null ? this.cache.get(id) : undefined;
    if (!hit) {
      throw new PriceListMissingError(
        appId === undefined
          ? 'Es ist keine aktive App mit Preisliste eingerichtet.'
          : `Für die App "${appId}" gibt es keine Preisliste (unbekannt oder inaktiv).`,
      );
    }
    return hit.table;
  }

  /** Die Stufe zu einem Schlüssel — auch eine archivierte — oder `null`. Bestandsschutz: Laufende zahlende Abos behalten eine archivierte Stufe und werden zum Altpreis abgerechnet. */
  tier(key: string | null, appId?: string): PriceTier | null {
    if (key === null) return null;
    const id = appId ?? this.defaultAppId; // UI 2.0: App-Auswahl (ohne App gilt die Standard-App)
    return (
      this.read(appId).tiers.find((s) => s.key === key) ??
      (id !== null ? this.cache.get(id)?.archived.find((s) => s.key === key) : undefined) ??
      null
    );
  }

  /** Ist der Schlüssel eine AKTIVE Stufe? */
  isActive(key: string, appId?: string): boolean {
    return this.read(appId).tiers.some((s) => s.key === key);
  }

  /** Id der Standard-App (siehe Klassenkommentar); `null`, solange keine App geladen ist. */
  get standardAppId(): string | null {
    return this.defaultAppId;
  }

  /** Liest die Preisliste einer App aus der DB in den Zwischenspeicher. */
  // UI 2.0: App-Auswahl (ohne App gilt die Standard-App)
  async reload(appId = this.defaultAppId): Promise<StoredPriceList | null> {
    if (appId === null) return null;
    const stored = await this.readStored(appId);
    if (stored === null) {
      this.cache.delete(appId);
      return null;
    }
    const table: PriceTable = {
      tiers: stored.allTiers.filter((s) => !s.archived).map(rowAsTier),
      taxRate: stored.taxRate,
      averageDays: stored.averageDays,
      paymentDueDays: stored.paymentDueDays,
    };
    // Eine Preisliste ohne aktive Stufe ist gültig (letzte Stufe archiviert): Abrechnung und Vorschlag finden dann keine
    // Stufe, zahlende Abos ohne Betrag landen in der Aufgabe `price_info_missing`. Nur vorhandene Stufen werden geprüft.
    // Ohne aktive Stufe entfällt nur die Prüfung „mindestens eine Stufe"; Steuersatz und Fristen werden weiter geprüft.
    const defects = table.tiers.length === 0 ? rateIssues(table) : issues(table);
    if (defects.length > 0) {
      throw new PriceConfigurationInvalidError(
        defects.map((m) => `Preisliste (Datenbank): ${m}`),
      );
    }
    this.cache.set(appId, {
      table,
      archived: stored.allTiers.filter((s) => s.archived).map(rowAsTier),
    });
    return stored;
  }

  /** Die gespeicherte Preisliste der App samt archivierter Stufen; `null` = leer. */
  async readStored(appId = this.defaultAppId): Promise<StoredPriceList | null> {
    if (!this.prisma || appId === null) return null;
    const list = await this.prisma.priceList.findUnique({ where: { appId } });
    if (!list) return null;
    const rows = await this.prisma.priceTier.findMany({
      where: { appId },
      orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
    });
    return {
      taxRate: Number(list.taxRatePercent),
      averageDays: list.averageDays,
      paymentDueDays: list.paymentTermDays,
      currency: list.currency,
      updatedAt: list.updatedAt.toISOString(),
      tiers: rows.filter((r) => r.archivedAt === null).map(rowAsTier),
      allTiers: rows.map((r) => ({ ...rowAsTier(r), archived: r.archivedAt !== null })),
    };
  }

  /**
   * Befüllt die Preisliste einer App, falls sie noch keine hat — genau
   * einmal. Eine zweite Instanz, die gleichzeitig startet, legt nichts doppelt
   * an (`createMany` mit `skipDuplicates`, Primärschlüssel `appId`).
   */
  async ensureSeeded(appId = this.defaultAppId): Promise<boolean> {
    if (appId === null) return false;
    const slug = (await this.prisma!.app.findUnique({ where: { id: appId }, select: { slug: true } }))?.slug;
    return this.seedIfEmpty(appId, slug === undefined ? undefined : this.manifest?.app(slug));
  }

  /** Die Startwerte einer App (Manifest, sonst Vorgaben) als Preisliste, OHNE etwas zu speichern (Anzeige vor dem ersten Speichern). */
  async startValues(appId: string): Promise<StoredPriceList> {
    const slug = (await this.prisma!.app.findUnique({ where: { id: appId }, select: { slug: true } }))?.slug;
    const app = slug === undefined ? undefined : this.manifest?.app(slug);
    // Eine App ohne Stufen im Manifest hat keine: keine Vorgabestufen, nur Steuersatz und Fristen als Startwerte.
    const table: PriceTable = app && priceTableFromManifest(app.billing)
      ? this.readFallback(app)
      : {
          tiers: [],
          taxRate: app?.billing.taxRatePercent ?? PRICE_PRESETS.taxRate,
          averageDays: app?.billing.averageDays ?? PRICE_PRESETS.averageDays,
          paymentDueDays: app?.billing.paymentTermDays ?? PRICE_PRESETS.paymentDueDays,
        };
    return { ...table, currency: 'EUR', updatedAt: null, allTiers: table.tiers.map((t) => ({ ...t, archived: false })) };
  }

  private async seedIfEmpty(appId: string, app: AppManifest | undefined): Promise<boolean> {
    const prisma = this.prisma!;
    const exists = await prisma.priceList.findUnique({
      where: { appId },
      select: { appId: true },
    });
    if (exists) return false;
    // Ohne Stufen im Manifest gibt es keine Preisliste (keine Vorgabepreise): Rechnungen bleiben gesperrt, bis die
    // Betreiberin Preise speichert.
    if (!app || !priceTableFromManifest(app.billing)) return false;
    const table = this.readFallback(app);
    await prisma.$transaction(async (tx) => {
      await tx.priceList.createMany({
        data: [
          {
            appId,
            taxRatePercent: table.taxRate,
            paymentTermDays: table.paymentDueDays,
            averageDays: table.averageDays,
            currency: 'EUR',
          },
        ],
        skipDuplicates: true,
      });
      await tx.priceTier.createMany({
        data: table.tiers.map((s, index) => ({
          appId,
          key: s.key,
          label: s.label,
          maxPersons: s.maxPersons,
          monthlyCent: s.monthlyCent,
          halfYearlyCent: s.halfYearlyCent,
          yearlyCent: s.yearlyCent,
          setupCent: s.setupCent,
          sortOrder: index,
        })),
        skipDuplicates: true,
      });
    });
    return true;
  }

  /** `billing` des App-Manifests, sonst die neutralen Vorgaben (nur zum Befüllen und ohne Datenbank). */
  private readFallback(app: AppManifest | undefined): PriceTable {
    const fromManifest = app ? priceTableFromManifest(app.billing) : null;
    if (!fromManifest) return PRICE_PRESETS;
    const defects = issues(fromManifest);
    if (defects.length > 0) {
      throw new PriceConfigurationInvalidError(defects.map((m) => `billing.tiers: ${m}`));
    }
    return fromManifest;
  }
}

function rowAsTier(r: {
  key: string;
  label: string;
  maxPersons: number | null;
  monthlyCent: number;
  halfYearlyCent: number;
  yearlyCent: number;
  setupCent: number;
}): PriceTier {
  return {
    key: r.key,
    label: r.label,
    maxPersons: r.maxPersons,
    monthlyCent: r.monthlyCent,
    halfYearlyCent: r.halfYearlyCent,
    yearlyCent: r.yearlyCent,
    setupCent: r.setupCent,
  };
}
