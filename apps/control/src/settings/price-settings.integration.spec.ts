import 'reflect-metadata';
import { join } from 'node:path';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { WITHOUT_SECOND_FACTOR } from '../common/decorators/without-second-factor.decorator';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { RoleGuard } from '../common/guards/role.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { AppsService } from '../apps/apps.service';
import type { ManifestService } from '../manifest/manifest.service';
import { PRICE_PRESETS, PricingConfigService } from '../invoices/pricing.config';
import { tierFor } from '../invoices/pricing.tier';
import { prisma, disconnect, ensureApp } from '../test-support/company-provisioning';
import { appManifestText, manifestDir, manifestServiceFor } from '../test-support/manifest-dir';
import { truncateAuditLog } from '../test-support/gobd-cleanup';
import type { PricesUpdateDto } from './dto/prices.dto';
import { PriceSettingsService, PricesInvalidError } from './price-settings.service';
import { PricesController } from './prices.controller';

/**
 * Preise als Admin gegen eine ECHTE Datenbank: Seed aus dem Manifest, Vorrang
 * der DB, Speichern mit Prüfung und Audit-Eintrag.
 */

jest.setTimeout(60_000);

const EXAMPLE = join(__dirname, '..', '..', '..', '..', 'manifest.example');
const Source = { ip: '203.0.113.7', userAgent: 'Jest-Integration' };
const Identifier = `preise-test-${Date.now()}`;
let Actor = { id: '', username: Identifier };

function manifestService(): ManifestService {
  return manifestServiceFor(EXAMPLE);
}

function exampleBilling() {
  return manifestService().apps[0]!.billing;
}

function build(manifest: ManifestService) {
  const config = new PricingConfigService(manifest, prisma, new AppsService(prisma, manifest));
  return { config, service: new PriceSettingsService(prisma, new AuditService(prisma), config) };
}

async function clear(): Promise<void> {
  await prisma.priceTier.deleteMany();
  await prisma.priceList.deleteMany();
  await prisma.app.deleteMany();
  await truncateAuditLog(prisma);
}

function update(over: Partial<PricesUpdateDto> = {}): PricesUpdateDto {
  return {
    taxRatePercent: 19,
    paymentTermDays: 21,
    averageDays: 60,
    tiers: [
      { key: 'klein', label: 'Klein', maxPersons: 10, monthlyCent: 1000, halfYearlyCent: 5500, yearlyCent: 11000, setupCent: 5000 },
      { key: 'gross', label: 'Groß', maxPersons: null, monthlyCent: 3000, halfYearlyCent: 16500, yearlyCent: 33000, setupCent: 5000 },
    ],
    ...over,
  };
}

describe('Preise als Admin (Integration)', () => {
  let config: PricingConfigService;
  let service: PriceSettingsService;

  beforeAll(async () => {
    const account = await prisma.user.create({
      data: { name: 'Preise-Test', username: Identifier, email: `${Identifier}@example.com` },
    });
    Actor = { id: account.id, username: Identifier };
  });

  beforeEach(async () => {
    await clear();
    ({ config, service } = build(manifestService()));
  });

  afterAll(async () => {
    await clear();
    await prisma.user.deleteMany({ where: { username: Identifier } });
    await disconnect();
  });

  it('befüllt eine leere Datenbank einmalig aus dem Manifest', async () => {
    await config.onModuleInit();
    const billing = exampleBilling();

    const rows = await prisma.priceTier.findMany({ orderBy: { sortOrder: 'asc' } });
    expect(rows.map((r) => r.key)).toEqual(billing.tiers.map((t) => t.key));
    expect(rows.map((r) => r.monthlyCent)).toEqual(
      billing.tiers.map((t) => t.monthlyCents ?? t.priceCents),
    );
    expect(config.read().tiers.map((t) => t.key)).toEqual(
      billing.tiers.map((t) => t.key),
    );
    expect(await prisma.priceList.count()).toBe(1);
  });

  it('nimmt als Standard-App die erste nach product.slug (crm vor crm-pro, obwohl crm-pro.yaml zuerst sortiert)', async () => {
    const tiers = (price: number) => `billing:\n  taxRatePercent: ${price}\n  tiers:\n    - key: a\n      label: A\n      priceCents: 1000\n`;
    const dir = manifestDir({
      'apps/crm-pro.yaml': appManifestText('crm-pro', tiers(7)),
      'apps/crm.yaml': appManifestText('crm', tiers(19)),
    });
    const manifest = manifestServiceFor(dir);
    const { config: own } = build(manifest);
    await own.onModuleInit();
    expect(manifest.defaultApp?.product.slug).toBe('crm');
    expect(own.read().taxRate).toBe(19);
  });

  it('fällt ohne Manifest auf die Vorgaben zurück und seedet damit', async () => {
    await ensureApp('ohne-manifest');
    const bare = new PricingConfigService(undefined, prisma);
    await bare.onModuleInit();
    expect(bare.read().tiers.map((t) => t.key)).toEqual(
      PRICE_PRESETS.tiers.map((t) => t.key),
    );
  });

  it('lässt der DB den Vorrang: ein Neustart überschreibt nichts', async () => {
    await config.onModuleInit();
    await service.update(update(), Actor, Source);

    // „Neustart" mit anderem Manifest: die DB gilt weiter.
    const restarted = build(manifestService()).config;
    await restarted.onModuleInit();
    expect(restarted.read().tiers.map((t) => t.key)).toEqual(['klein', 'gross']);
    expect(restarted.read().paymentDueDays).toBe(21);
    expect(restarted.read().averageDays).toBe(60);
    // Die Stufenzuordnung rechnet mit der DB-Tafel.
    expect(tierFor(11, restarted.read().tiers)?.key).toBe('gross');
  });

  it('speichert, schreibt price.updated mit Vorher/Nachher und aktualisiert read()', async () => {
    await config.onModuleInit();
    const result = await service.update(update(), Actor, Source);

    expect(result.paymentTermDays).toBe(21);
    expect(config.read().tiers).toHaveLength(2);

    const evidence = await prisma.auditLog.findMany({
      where: { actor: Identifier, action: AUDIT_ACTION.priceUpdated },
    });
    expect(evidence).toHaveLength(1);
    const e = evidence[0]!;
    expect(e).toMatchObject({ objectType: 'PriceList', ip: Source.ip, userId: Actor.id });
    const before = e.beforeValue as { tiers: { key: string }[]; paymentTermDays: number };
    const after = e.afterValue as { tiers: { key: string }[]; paymentTermDays: number };
    expect(before.tiers.length).toBe(exampleBilling().tiers.length);
    expect(after.tiers.map((s) => s.key)).toEqual(['klein', 'gross', ...before.tiers.map((s) => s.key).filter((k) => k !== 'klein' && k !== 'gross')]);
    expect(after.paymentTermDays).toBe(21);
    // Keine Zugangsdaten im Nachweis.
    expect(JSON.stringify(e.afterValue)).not.toMatch(/password|totp/i);
  });

  it('archiviert fehlende und markierte Stufen, löscht aber nie', async () => {
    await config.onModuleInit();
    await service.update(update(), Actor, Source);

    const archivedRows = await prisma.priceTier.findMany({ where: { archivedAt: { not: null } } });
    expect(archivedRows.length).toBeGreaterThan(0);

    const keyOld = archivedRows[0]!.key;
    expect(config.isActive(keyOld)).toBe(false);
    // Altwerte bleiben nachschlagbar (Rechnungsposten, Organisationen).
    expect(config.tier(keyOld)?.key).toBe(keyOld);

    // Archivieren per Markierung
    const marked = update({
      tiers: [
        { ...update().tiers[0]!, archived: true },
        ...update().tiers.slice(1),
      ],
    });
    await service.update(marked, Actor, Source);
    expect(config.isActive('klein')).toBe(false);
    expect(config.tier('klein')?.label).toBe('Klein');
    expect(await prisma.priceTier.count({ where: { key: 'klein' } })).toBe(1);
  });

  it('weist eine unstimmige Liste ab: nichts gespeichert, kein Nachweis', async () => {
    await config.onModuleInit();
    const before = await prisma.priceTier.findMany({ orderBy: { key: 'asc' } });

    const gaps = update({
      tiers: [
        { key: 'a', label: 'A', maxPersons: 10, monthlyCent: 1, halfYearlyCent: 1, yearlyCent: 1, setupCent: 0 },
        { key: 'b', label: 'B', maxPersons: 5, monthlyCent: 1, halfYearlyCent: 1, yearlyCent: 1, setupCent: 0 },
      ],
    });
    await expect(service.update(gaps, Actor, Source)).rejects.toBeInstanceOf(PricesInvalidError);

    const duplicate = update({
      tiers: [
        { key: 'a', label: 'A', maxPersons: null, monthlyCent: 1, halfYearlyCent: 1, yearlyCent: 1, setupCent: 0 },
        { key: 'a', label: 'A2', maxPersons: null, monthlyCent: 1, halfYearlyCent: 1, yearlyCent: 1, setupCent: 0 },
      ],
    });
    await expect(service.update(duplicate, Actor, Source)).rejects.toBeInstanceOf(PricesInvalidError);

    expect(await prisma.priceTier.findMany({ orderBy: { key: 'asc' } })).toEqual(before);
    expect(
      await prisma.auditLog.count({ where: { action: AUDIT_ACTION.priceUpdated } }),
    ).toBe(0);
  });

  it('führt je App eine eigene Preisliste: derselbe Schlüssel in zwei Apps ist erlaubt', async () => {
    const tiers = (price: number) =>
      `billing:\n  taxRatePercent: 7\n  tiers:\n    - key: basic\n      label: Basic\n      priceCents: ${price}\n`;
    const two = build(
      manifestServiceFor(
        manifestDir({
          'apps/alpha.yaml': appManifestText('alpha', tiers(1000)),
          'apps/beta.yaml': appManifestText('beta', tiers(2000)),
        }),
      ),
    );
    await two.config.onModuleInit();

    const apps = await prisma.app.findMany({ orderBy: { slug: 'asc' } });
    expect(apps.map((a) => a.slug)).toEqual(['alpha', 'beta']);
    expect(await prisma.priceTier.count({ where: { key: 'basic' } })).toBe(2);
    expect(await prisma.priceList.count()).toBe(2);
    expect(two.config.read(apps[0]!.id).tiers[0]!.monthlyCent).toBe(1000);
    expect(two.config.read(apps[1]!.id).tiers[0]!.monthlyCent).toBe(2000);
    expect(two.config.read(apps[1]!.id).taxRate).toBe(7);
    // Ohne App-Angabe gilt die Standard-App (erste nach Slug).
    expect(two.config.read().tiers[0]!.monthlyCent).toBe(1000);

    // Der Schlüssel ist je App eindeutig, nicht übergreifend.
    await expect(
      prisma.priceTier.create({
        data: { appId: apps[0]!.id, key: 'basic', label: 'doppelt', monthlyCent: 1, halfYearlyCent: 1, yearlyCent: 1, setupCent: 0, sortOrder: 5 },
      }),
    ).rejects.toThrow();
  });

  it('speichert nur die Preisliste der Standard-App; die andere bleibt unverändert', async () => {
    const tiers = (price: number) =>
      `billing:\n  tiers:\n    - key: basic\n      label: Basic\n      priceCents: ${price}\n`;
    const two = build(
      manifestServiceFor(
        manifestDir({
          'apps/alpha.yaml': appManifestText('alpha', tiers(1000)),
          'apps/beta.yaml': appManifestText('beta', tiers(2000)),
        }),
      ),
    );
    await two.config.onModuleInit();
    const beta = await prisma.app.findUniqueOrThrow({ where: { slug: 'beta' } });

    await two.service.update(update(), Actor, Source);

    expect(two.config.read(beta.id).tiers.map((t) => t.key)).toEqual(['basic']);
    expect(two.config.read(beta.id).tiers[0]!.monthlyCent).toBe(2000);
    expect(two.config.read().tiers.map((t) => t.key)).toEqual(['klein', 'gross']);
  });

  it('ohne App meldet GET einen fachlichen Fehler statt zu raten', async () => {
    const none = build(manifestServiceFor('/nicht/da'));
    await none.config.onModuleInit();
    await expect(none.service.get()).rejects.toMatchObject({ errorCode: 'no_app' });
  });

  it('GET befüllt eine fehlende Preisliste einmalig nach', async () => {
    await config.onModuleInit();
    await prisma.priceTier.deleteMany();
    await prisma.priceList.deleteMany();
    const list = await service.get();
    expect(list.tiers.length).toBeGreaterThan(0);
    expect(list.tiers.every((s) => s.archived === false)).toBe(true);
  });

  it('Controller: speichern über die Route; Schreiben hängt am zweiten Faktor, Lesen nicht', async () => {
    await config.onModuleInit();
    const controller = new PricesController(service);
    await controller.get();
    const result = await controller.update(
      { id: Actor.id, username: Identifier } as never,
      update(),
      { ip: Source.ip, headers: { 'user-agent': Source.userAgent } } as never,
    );
    expect(result.tiers.map((s) => s.key).slice(0, 2)).toEqual(['klein', 'gross']);

    const guards = Reflect.getMetadata(GUARDS_METADATA, PricesController) as unknown[];
    // Dazwischen der RoleGuard: staff wird abgewiesen, ohne vorher nach einem Nachweis gefragt zu werden.
    expect(guards).toEqual([SessionGuard, RoleGuard, SecondFactorGuard]);
    const proto = PricesController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(WITHOUT_SECOND_FACTOR, proto['get']!)).toBeTruthy();
    expect(Reflect.getMetadata(WITHOUT_SECOND_FACTOR, proto['update']!)).toBeUndefined();
  });
});
