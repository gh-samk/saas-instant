import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import { WITHOUT_SECOND_FACTOR } from '../common/decorators/without-second-factor.decorator';
import { REQUIRED_ROLE } from '../common/decorators/require-role.decorator';
import { RoleGuard } from '../common/guards/role.guard';
import { SecondFactorGuard } from '../common/guards/second-factor.guard';
import { SessionGuard } from '../common/guards/session.guard';
import { truncateAuditLog } from '../test-support/gobd-cleanup';
import { cleanUp, disconnect, ensureApp, newPrefix, prisma } from '../test-support/company-provisioning';
import { AppSettingsController } from './app-settings.controller';
import { AppSettingsService } from './app-settings.service';
import { AppSettingsUpdateDto } from './dto/app-settings.dto';

jest.setTimeout(60_000);

const PREFIX = newPrefix('appset');
const SLUG = `${PREFIX}-a`;
const SOURCE = { ip: '203.0.113.7', userAgent: 'Jest-Integration' };
const user = { id: '', username: PREFIX };
const service = new AppSettingsService(prisma, new AuditService(prisma));

beforeAll(async () => {
  const account = await prisma.user.create({
    data: { name: 'App-Test', username: PREFIX, email: `${PREFIX}@example.com` },
  });
  user.id = account.id;
  await ensureApp(SLUG);
});

afterAll(async () => {
  await truncateAuditLog(prisma);
  await cleanUp(PREFIX);
  await prisma.priceTier.deleteMany({ where: { app: { slug: SLUG } } });
  await prisma.priceList.deleteMany({ where: { app: { slug: SLUG } } });
  await prisma.app.deleteMany({ where: { slug: SLUG } });
  await prisma.user.deleteMany({ where: { username: PREFIX } });
  await disconnect();
});

const errorsOf = async (body: object) =>
  (await validate(plainToInstance(AppSettingsUpdateDto, body))).map((e) => e.property);

describe('Einstellungen je App', () => {
  it('listet die aktive App mit Demo-Schalter und Testdauer', async () => {
    const list = await service.list();
    expect(list.find((a) => a.slug === SLUG)).toMatchObject({ slug: SLUG, name: SLUG, demoEnabled: false, trialDays: 14, iconUrl: null, id: expect.any(String), subscriptionCount: expect.any(Number) });
  });

  it('speichert und schreibt den Audit-Eintrag mit alt/neu; ohne Änderung kein Eintrag', async () => {
    const result = await service.update(SLUG, { demoEnabled: true, trialDays: 30 }, user, SOURCE);
    expect(result).toMatchObject({ slug: SLUG, demoEnabled: true, trialDays: 30 });
    const entries = await prisma.auditLog.findMany({
      where: { actor: PREFIX, action: AUDIT_ACTION.appSettingsUpdated },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ objectType: 'App', userId: user.id, ip: SOURCE.ip });
    expect(entries[0]!.beforeValue).toEqual({ app: SLUG, demoEnabled: false, trialDays: 14 });
    expect(entries[0]!.afterValue).toEqual({ app: SLUG, demoEnabled: true, trialDays: 30 });

    await service.update(SLUG, { trialDays: 30 }, user, SOURCE);
    expect(
      await prisma.auditLog.count({ where: { actor: PREFIX, action: AUDIT_ACTION.appSettingsUpdated } }),
    ).toBe(1);
  });

  it('schaltet die Update-Automatik je App und protokolliert es', async () => {
    const result = await service.update(SLUG, { autoUpdate: true }, user, SOURCE);
    expect(result).toMatchObject({ slug: SLUG, autoUpdate: true, latestVersion: null, outdatedInstances: 0 });
    expect((await prisma.app.findUniqueOrThrow({ where: { slug: SLUG } })).autoUpdate).toBe(true);
    await service.update(SLUG, { autoUpdate: false }, user, SOURCE);
  });

  it('lässt laufende Testphasen unberührt (trialEndsAt bleibt)', async () => {
    const app = await prisma.app.findUniqueOrThrow({ where: { slug: SLUG } });
    const company = await prisma.company.create({ data: { name: `${PREFIX} Lauf` } });
    const sub = await prisma.subscription.create({
      data: { companyId: company.id, appId: app.id, phase: 'trial', trialEndsAt: new Date('2098-01-10') },
    });
    await service.update(SLUG, { trialDays: 90 }, user, SOURCE);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).trialEndsAt).toEqual(
      new Date('2098-01-10'),
    );
  });

  it('lehnt eine unbekannte App mit 404 ab', async () => {
    await expect(service.update('gibt-es-nicht', { trialDays: 5 }, user, SOURCE)).rejects.toMatchObject({
      errorCode: 'app_not_found',
    });
  });

  it('begrenzt die Testdauer auf 1 bis 365 ganze Tage', async () => {
    expect(await errorsOf({ trialDays: 0 })).toEqual(['trialDays']);
    expect(await errorsOf({ trialDays: 366 })).toEqual(['trialDays']);
    expect(await errorsOf({ trialDays: 1.5 })).toEqual(['trialDays']);
    expect(await errorsOf({ demoEnabled: 'ja' })).toEqual(['demoEnabled']);
    expect(await errorsOf({ trialDays: 1 })).toEqual([]);
    expect(await errorsOf({ trialDays: 365, demoEnabled: false })).toEqual([]);
  });

  it('Controller: Admin-only, Speichern hinter dem zweiten Faktor, Lesen ohne', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AppSettingsController)).toEqual([
      SessionGuard,
      RoleGuard,
      SecondFactorGuard,
    ]);
    const proto = AppSettingsController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(WITHOUT_SECOND_FACTOR, proto['list']!)).toBeTruthy();
    expect(Reflect.getMetadata(WITHOUT_SECOND_FACTOR, proto['update']!)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRED_ROLE, proto['update']!)).toBe('admin');
  });
});
