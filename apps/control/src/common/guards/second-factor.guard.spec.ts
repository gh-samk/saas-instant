import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { SessionService } from '../../auth/session.service';
import { LoginFailedError } from '../errors/business-error';
import { buildLogin, TEST_PASSWORD } from '../../test-support/login-provisioning';
import { WITHOUT_SECOND_FACTOR } from '../decorators/without-second-factor.decorator';
import { AppSettingsController } from '../../settings/app-settings.controller';
import { SecondFactorGuard } from './second-factor.guard';

// argon2 ist absichtlich langsam.
jest.setTimeout(60_000);

/**
 * [K4] — die Nachweispflicht wird jetzt DEKLARATIV durchgesetzt. Diese Tests
 * prüfen die Durchsetzung an der Stelle, an der sie stattfindet: im Guard.
 */
describe('SecondFactorGuard', () => {
  /** Baut Guard und Kontext um einen Benutzer und einen Body herum. */
  async function build(options: {
    body?: unknown;
    headers?: Record<string, string>;
    evidenceAt?: Date | null;
    exception?: string;
    withoutUser?: boolean;
  }) {
    const provisioning = await buildLogin({ loginCodeEnabled: true });
    const reflector = {
      get: () => options.exception,
    } as unknown as Reflector;
    const guard = new SecondFactorGuard(reflector, provisioning.access, {} as SessionService, {} as ConfigService, provisioning.audit);
    const req = {
      user: options.withoutUser ? undefined : provisioning.sessionUser,
      sessionEvidenceAt: options.evidenceAt ?? null,
      body: options.body,
      ip: '203.0.113.5',
      headers: { 'user-agent': 'Jest', ...(options.headers ?? {}) },
    };
    const context = {
      getHandler: () => () => undefined,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    };
    return { guard, context, provisioning };
  }

  it('weist eine gealterte Sitzung ohne Nachweis ab', async () => {
    const { guard, context } = await build({
      body: {},
      evidenceAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });

    await expect(guard.canActivate(context as never)).rejects.toBeInstanceOf(
      LoginFailedError,
    );
  });

  it('weist einen FALSCHEN Nachweis ab und zählt den Fehlversuch', async () => {
    const { guard, context, provisioning } = await build({
      body: { currentPassword: 'wrong' },
      evidenceAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });

    await expect(guard.canActivate(context as never)).rejects.toBeInstanceOf(
      LoginFailedError,
    );
    expect(provisioning.data.user[0].failedAttempts).toBe(1);
  });

  it('lässt das richtige Passwort durch', async () => {
    const { guard, context } = await build({
      body: { currentPassword: TEST_PASSWORD },
      evidenceAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });

    await expect(guard.canActivate(context as never)).resolves.toBe(true);
  });

  // [M12] Logo-Upload (rohes Bild) und -Entfernen (kein Body) tragen den
  // Nachweis im Kopf `x-second-factor` (Base64 eines JSON).
  const header = (evidence: object): string =>
    Buffer.from(JSON.stringify(evidence), 'utf8').toString('base64');

  it('nimmt den Nachweis aus dem Kopf, wenn der Body keinen trägt', async () => {
    const { guard, context } = await build({
      body: {},
      headers: { 'x-second-factor': header({ currentPassword: TEST_PASSWORD }) },
      evidenceAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });

    await expect(guard.canActivate(context as never)).resolves.toBe(true);
  });

  it('weist einen falschen oder unlesbaren Nachweis im Kopf ab', async () => {
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const value of [header({ currentPassword: 'wrong' }), '%%%kein-base64%%%', header([])]) {
      const { guard, context } = await build({
        body: {},
        headers: { 'x-second-factor': value },
        evidenceAt: stale,
      });
      await expect(guard.canActivate(context as never)).rejects.toBeInstanceOf(
        LoginFailedError,
      );
    }
  });

  it('lässt eine FRISCHE Sitzung ohne Nachweis durch (Ersteinrichtung)', async () => {
    const { guard, context } = await build({ body: {}, evidenceAt: new Date() });

    await expect(guard.canActivate(context as never)).resolves.toBe(true);
  });

  it('behandelt eine Sitzung ohne Nachweiszeitpunkt als nicht frisch', async () => {
    const { guard, context } = await build({ body: {}, evidenceAt: null });

    await expect(guard.canActivate(context as never)).rejects.toBeInstanceOf(
      LoginFailedError,
    );
  });

  it('lässt eine ausdrücklich ausgenommene Route ohne alles durch', async () => {
    const { guard, context } = await build({
      body: {},
      evidenceAt: null,
      exception: 'Lesend.',
    });

    await expect(guard.canActivate(context as never)).resolves.toBe(true);
  });

  it('glaubt einem Body nichts, was keine Zeichenkette ist', async () => {
    // Guards laufen VOR der ValidationPipe; der Body ist hier ungeprüft.
    const { guard, context } = await build({
      body: { currentPassword: { toString: () => TEST_PASSWORD } },
      evidenceAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });

    await expect(guard.canActivate(context as never)).rejects.toBeInstanceOf(
      LoginFailedError,
    );
  });

  it('bricht laut ab, wenn der SitzungGuard fehlt', async () => {
    // Sonst wäre die Route unbemerkt ungeschützt.
    const { guard, context } = await build({ body: {}, withoutUser: true });

    await expect(guard.canActivate(context as never)).rejects.toThrow(
      /SitzungGuard/,
    );
  });

  it('benutzt denselben Metadatenschlüssel wie der Decorator', () => {
    expect(WITHOUT_SECOND_FACTOR).toBe('withoutSecondFactor');
  });
});

/**
 * Das Frischefenster von zwei Stunden an der Route, die Mailvorlagen speichert (`PUT /settings/apps/:slug/mails/:kind`),
 * und die Ausnahme der lesenden Route.
 */
describe('SecondFactorGuard an den Mail-Vorlagen-Routen', () => {
  async function guardFor(handler: object, evidenceAgeMs: number) {
    const provisioning = await buildLogin({ loginCodeEnabled: true });
    const guard = new SecondFactorGuard(new Reflector(), provisioning.access, {} as SessionService, {} as ConfigService, provisioning.audit);
    const req = {
      user: provisioning.sessionUser,
      sessionEvidenceAt: new Date(Date.now() - evidenceAgeMs),
      body: {},
      ip: '203.0.113.5',
      headers: { 'user-agent': 'Jest' },
    };
    const context = { getHandler: () => handler, switchToHttp: () => ({ getRequest: () => req }) };
    return { guard, context };
  }
  const proto = AppSettingsController.prototype as unknown as Record<string, object>;
  const MINUTE = 60 * 1000;

  it('PUT: ein Nachweis von vor 121 Minuten braucht einen neuen (401), der von vor 119 Minuten nicht', async () => {
    const stale = await guardFor(proto['saveMail']!, 121 * MINUTE);
    const rejected = await stale.guard.canActivate(stale.context as never).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(LoginFailedError);
    expect((rejected as LoginFailedError).getStatus()).toBe(401);

    const fresh = await guardFor(proto['saveMail']!, 119 * MINUTE);
    await expect(fresh.guard.canActivate(fresh.context as never)).resolves.toBe(true);
  });

  it('DELETE verlangt dasselbe Fenster; GET (nur Lesen) braucht auch nach Stunden keinen Nachweis', async () => {
    const stale = await guardFor(proto['resetMail']!, 121 * MINUTE);
    await expect(stale.guard.canActivate(stale.context as never)).rejects.toBeInstanceOf(LoginFailedError);
    const read = await guardFor(proto['listMails']!, 25 * 60 * MINUTE);
    await expect(read.guard.canActivate(read.context as never)).resolves.toBe(true);
  });
});

/** Das Fenster wächst mit jeder gelungenen Bestätigung, aber nicht mit einer bloßen Erneuerung. */
describe('SecondFactorGuard: Fenster verlängern', () => {
  const STARTED = new Date(Date.now() - 5 * 60 * 60 * 1000);

  async function setup(evidenceAgeMs: number, body: unknown) {
    const provisioning = await buildLogin({ loginCodeEnabled: true });
    const issued: unknown[][] = [];
    const cookies: unknown[][] = [];
    const session = {
      createToken: async (...args: unknown[]) => {
        issued.push(args);
        return 'neues-token';
      },
    } as unknown as SessionService;
    const config = { get: () => undefined } as unknown as ConfigService;
    const guard = new SecondFactorGuard(new Reflector(), provisioning.access, session, config, provisioning.audit);
    const req = {
      user: provisioning.sessionUser,
      sessionEvidenceAt: new Date(Date.now() - evidenceAgeMs),
      sessionStartedAt: STARTED,
      method: 'PUT',
      originalUrl: '/api/settings/issuer?x=1',
      body,
      ip: '203.0.113.5',
      headers: { 'user-agent': 'Jest' },
    };
    const context = {
      getHandler: () => () => undefined,
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({ cookie: (...a: unknown[]) => cookies.push(a) }),
      }),
    };
    return { guard, context, issued, cookies, userId: provisioning.sessionUser.id, data: provisioning.data };
  }
  const HOUR = 60 * 60 * 1000;

  it('nach 2 Stunden wird wieder gefragt, die Bestätigung stellt ein Token mit frischem Zeitpunkt aus', async () => {
    const s = await setup(3 * HOUR, { currentPassword: TEST_PASSWORD });
    await expect(s.guard.canActivate(s.context as never)).resolves.toBe(true);
    expect(s.issued).toHaveLength(1);
    expect(s.issued[0]![0]).toBe(s.userId);
    expect(Math.abs((s.issued[0]![1] as Date).getTime() - Date.now())).toBeLessThan(5_000);
    expect(s.issued[0]![2]).toBe(STARTED);
    expect(s.cookies[0]![0]).toBe('session');
    expect(s.cookies[0]![1]).toBe('neues-token');
    // Genau ein Eintrag, mit Route (ohne Query) und Angabe zum Frischefenster.
    const entries = s.data.audit.filter((e) => e.action === 'second_factor.confirmed');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      userId: s.userId,
      objectType: 'User',
      afterValue: { route: 'PUT /api/settings/issuer', evidenceAlways: false },
      ip: '203.0.113.5',
      userAgent: 'Jest',
    });
  });

  it('innerhalb des Fensters wird nichts neu ausgestellt (keine Verlängerung ohne Bestätigung)', async () => {
    const s = await setup(1 * HOUR, {});
    await expect(s.guard.canActivate(s.context as never)).resolves.toBe(true);
    expect(s.issued).toHaveLength(0);
    expect(s.cookies).toHaveLength(0);
    expect(s.data.audit.some((e) => e.action === 'second_factor.confirmed')).toBe(false);
  });

  it('ein falscher Nachweis verlängert nichts', async () => {
    const s = await setup(3 * HOUR, { currentPassword: 'falsch' });
    await expect(s.guard.canActivate(s.context as never)).rejects.toBeInstanceOf(LoginFailedError);
    expect(s.issued).toHaveLength(0);
    expect(s.data.audit.some((e) => e.action === 'second_factor.confirmed')).toBe(false);
  });
});
