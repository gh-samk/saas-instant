import { join } from 'path';
import { mkdirSync, symlinkSync, writeFileSync } from 'fs';
import { Test } from '@nestjs/testing';
import {
  adminPresets,
  checkAdminManifest,
  checkAppManifest,
  loadManifestDir,
} from './manifest.loader';
import { ManifestError } from './manifest.types';
import { ManifestService } from './manifest.service';
import { PublicConfigController } from './public-config.controller';
import { ADMIN_NAME_PRESET, isBound } from './sections/product';
import { appManifestText, manifestDir } from '../test-support/manifest-dir';

const EXAMPLE = join(__dirname, '..', '..', '..', '..', 'manifest.example');

const APP = appManifestText;
const tempDir = manifestDir;

describe('Manifestverzeichnis laden', () => {
  it('liefert neutrale Vorgaben ohne App, wenn das Verzeichnis fehlt', () => {
    const e = loadManifestDir('/nicht/vorhanden');
    expect(e.loadedFrom).toBeNull();
    expect(e.apps).toEqual([]);
    expect(e.admin.mail.senderName).toBe(ADMIN_NAME_PRESET);
    expect(e.admin.ui.logoUrl).toBeNull();
    expect(e.admin.provisioning.ownApplications).toEqual([]);
  });

  it('lädt das Beispielverzeichnis vollständig und gültig', () => {
    const e = loadManifestDir(EXAMPLE);
    expect(e.loadedFrom).toBe(EXAMPLE);
    expect(e.admin.mail.senderAddress).toBe('noreply@example.com');
    expect(e.admin.billing.issuer.name).toBe('Example Company');
    expect(e.apps).toHaveLength(1);
    const app = e.apps[0]!;
    expect(app.manifest.product).toEqual({ name: 'Beispiel-App', slug: 'beispiel-app' });
    expect(app.manifest.billing.tiers).toHaveLength(2);
    expect(app.manifest.provisioning.instanceEnv['INSTANCE_MODE']).toBe('production');
    expect(app.manifest.app).toMatchObject({ demoEnabled: false, trialDays: 14 });
    expect(app.manifest.app.metrics).toEqual([
      { key: 'circles', title: 'Kreise', type: 'count' },
      { key: 'last_entry_at', title: 'Letzter Eintrag', type: 'date' },
    ]);
    expect(app.text).toContain('slug: beispiel-app');
  });

  it('lädt mehrere Apps nach Slug sortiert; JSON ist erlaubt', () => {
    const dir = tempDir({
      'apps/zeta.yaml': APP('zeta'),
      'apps/alpha.json': JSON.stringify({ product: { name: 'Alpha', slug: 'alpha' } }),
    });
    expect(loadManifestDir(dir).apps.map((a) => a.manifest.product.slug)).toEqual(['alpha', 'zeta']);
  });

  it('lädt ohne admin.yaml die Vorgaben der Verwaltung', () => {
    const dir = tempDir({ 'apps/a.yaml': APP('a') });
    expect(loadManifestDir(dir).admin).toEqual(adminPresets());
  });

  it('meldet kaputtes YAML mit Dateiname', () => {
    const dir = tempDir({ 'admin.yaml': 'mail: [unclosed' });
    expect(() => loadManifestDir(dir)).toThrow(/admin\.yaml.*lässt sich nicht lesen/s);
  });

  it('verlangt, dass der Dateiname zu product.slug passt', () => {
    const dir = tempDir({ 'apps/falsch.yaml': APP('richtig') });
    expect(() => loadManifestDir(dir)).toThrow(/Dateiname muss zu product\.slug passen/);
  });

  it('lehnt zwei Dateien mit demselben Slug ab', () => {
    const dir = tempDir({
      'apps/a.yaml': APP('a'),
      'apps/a.json': JSON.stringify({ product: { name: 'A', slug: 'a' } }),
    });
    expect(() => loadManifestDir(dir)).toThrow(/"a" kommt doppelt vor/);
  });

  it('meldet eine symbolische Verknüpfung als Fehler mit Pfad, statt sie zu überspringen', () => {
    const dir = tempDir({ 'echt.yaml': APP('a') });
    mkdirSync(join(dir, 'apps'));
    symlinkSync(join(dir, 'echt.yaml'), join(dir, 'apps', 'a.yaml'));
    expect(() => loadManifestDir(dir)).toThrow(/apps[\\/]a\.yaml: ist eine symbolische Verknüpfung/);
  });

  it('sortiert Apps nach product.slug, nicht nach Dateiname (crm-pro.yaml < crm.yaml)', () => {
    const dir = tempDir({ 'apps/crm-pro.yaml': APP('crm-pro'), 'apps/crm.yaml': APP('crm') });
    expect(loadManifestDir(dir).apps.map((a) => a.manifest.product.slug)).toEqual(['crm', 'crm-pro']);
  });

  it('weist ein Manifestverzeichnis ab, das eine symbolische Verknüpfung ist', () => {
    const real = tempDir({ 'apps/a.yaml': APP('a') });
    const link = join(tempDir(), 'manifests');
    symlinkSync(real, link);
    expect(() => loadManifestDir(link)).toThrow(/ist eine symbolische Verknüpfung/);
  });

  it('weist ein apps/-Verzeichnis ab, das eine symbolische Verknüpfung ist', () => {
    const real = tempDir({ 'a.yaml': APP('a') });
    const dir = tempDir();
    symlinkSync(real, join(dir, 'apps'));
    expect(() => loadManifestDir(dir)).toThrow(/apps: ist eine symbolische Verknüpfung/);
  });

  it('meldet eine unlesbare Datei (kaputtes JSON) mit Pfad', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'apps'));
    writeFileSync(join(dir, 'apps', 'a.json'), '{kaputt');
    expect(() => loadManifestDir(dir)).toThrow(/a\.json.*lässt sich nicht lesen/s);
  });

  it('lehnt admin.yaml und admin.yml nebeneinander ab', () => {
    const dir = tempDir({ 'admin.yaml': '{}', 'admin.yml': '{}' });
    expect(() => loadManifestDir(dir)).toThrow(/mehrere Verwaltungs-Manifeste/);
  });

  it('sammelt die Fehler aller Dateien in einer Meldung', () => {
    const dir = tempDir({
      'admin.yaml': 'ui:\n  logoUrl: logo.png\n',
      'apps/a.yaml': 'product:\n  name: A\n',
    });
    let message = '';
    try {
      loadManifestDir(dir);
    } catch (e) {
      message = (e as ManifestError).message;
    }
    expect(message).toContain('admin.yaml: ui.logoUrl');
    expect(message).toContain('a.yaml: product.slug: fehlt');
  });
});

describe('Verwaltungs-Manifest validieren', () => {
  function errorFrom(raw: unknown): string {
    try {
      checkAdminManifest(raw);
    } catch (e) {
      return (e as ManifestError).error.join('\n');
    }
    return '';
  }

  it('Vorgaben sind selbst gültig', () => {
    expect(() => adminPresets()).not.toThrow();
  });

  it('sammelt mehrere Fehler mit Pfad', () => {
    const text = errorFrom({
      mail: { senderAddress: 'keine-adresse' },
      billing: { issuer: { legalForm: 'gmbh' }, retentionYears: 99 },
      provisioning: { ownApplications: 5 },
      ui: { logoUrl: 'logo.png' },
    });
    for (const path of ['mail.senderAddress', 'billing.issuer.legalForm', 'billing.retentionYears', 'provisioning.ownApplications', 'ui.logoUrl']) {
      expect(text).toContain(path);
    }
  });

  it('kennt die Abschnitte der Apps nicht', () => {
    const text = errorFrom({ product: { name: 'X', slug: 'x' }, billing: {}, app: {} });
    expect(text).toContain('product: unbekannter Abschnitt');
    expect(text).toContain('app: unbekannter Abschnitt');
    expect(text).not.toContain('billing:');
  });

  it('lehnt eine Nicht-Objekt-Wurzel ab', () => {
    expect(errorFrom(['a'])).toContain('Wurzel');
  });
});

describe('App-Manifest validieren', () => {
  function errorFrom(raw: unknown): string {
    try {
      checkAppManifest(raw);
    } catch (e) {
      return (e as ManifestError).error.join('\n');
    }
    return '';
  }
  const product = { name: 'X', slug: 'x' };

  it('braucht product.name und product.slug', () => {
    const text = errorFrom({});
    expect(text).toContain('product.name: fehlt');
    expect(text).toContain('product.slug: fehlt');
    expect(errorFrom({ product: { name: 'X' } })).toContain('product.slug: fehlt');
    expect(errorFrom({ product: { name: 'X', slug: 'Ungültig Slug' } })).toContain('product.slug');
  });

  it('der Absendername folgt dem Namen der App, solange er nicht überschrieben ist', () => {
    expect(checkAppManifest({ product }).mail.senderName).toBe('X');
    expect(checkAppManifest({ product, mail: { senderName: 'Eigener' } }).mail.senderName).toBe('Eigener');
  });

  it('Vorgaben des Abschnitts app: Demo aus, Testphase 14 Tage, keine Kennzahlen', () => {
    expect(checkAppManifest({ product }).app).toEqual({ demoEnabled: false, trialDays: 14, metrics: [] });
  });

  it('liest app.demo, app.trial und app.metrics', () => {
    const app = checkAppManifest({
      product,
      app: {
        demo: { enabled: true },
        trial: { days: 30 },
        metrics: [{ key: 'a_b1', title: 'A', type: 'percent' }],
      },
    }).app;
    expect(app).toEqual({ demoEnabled: true, trialDays: 30, metrics: [{ key: 'a_b1', title: 'A', type: 'percent' }] });
  });

  it('meldet ungültige Werte des Abschnitts app mit Pfad', () => {
    const text = errorFrom({
      product,
      app: {
        demo: { enabled: 'ja' },
        trial: { days: 2.5 },
        metrics: [
          { key: 'Gross', title: '', type: 'weird' },
          { key: 'dup', title: 'A', type: 'text' },
          { key: 'dup', title: 'B', type: 'text' },
          { title: 'ohne key' },
          5,
        ],
      },
    });
    for (const path of ['app.demo.enabled', 'app.trial.days', 'app.metrics[0].key', 'app.metrics[0].title', 'app.metrics[0].type', 'app.metrics[2].key', 'app.metrics[3].key: fehlt', 'app.metrics[4]']) {
      expect(text).toContain(path);
    }
    expect(errorFrom({ product, app: { trial: { days: 0 } } })).toContain('app.trial.days');
    expect(errorFrom({ product, app: { metrics: 'x' } })).toContain('app.metrics: muss eine Liste sein');
  });

  it('sammelt Fehler in Abrechnung und Provisionierung; Aussteller-Angaben gehören nicht hierher', () => {
    const text = errorFrom({
      product,
      billing: { taxRatePercent: -1, tiers: [{ label: 'x' }, { key: 'a', priceCents: -1 }] },
      provisioning: { subdomainPattern: 'fest.example.com', metricsPath: 'metrics' },
      ui: {},
    });
    expect(text).toContain('billing.taxRatePercent');
    expect(text).toContain('billing.tiers[0].key');
    expect(text).toContain('billing.tiers[1].priceCents');
    expect(text).toContain('{slug}');
    expect(text).toContain('provisioning.metricsPath');
    expect(text).toContain('ui: unbekannter Abschnitt');
  });

  it('lehnt doppelte Stufenschlüssel und falsche Typen ab', () => {
    const text = errorFrom({
      product,
      billing: { tiers: [{ key: 'a' }, { key: 'a' }] },
      mail: 5,
      provisioning: { instanceEnv: { A: { x: 1 } } },
    });
    expect(text).toContain('kommt doppelt vor');
    expect(text).toContain('mail: muss ein Objekt sein');
    expect(text).toContain('provisioning.instanceEnv.A');
  });

  it('erlaubt denselben Stufenschlüssel in zwei verschiedenen Apps', () => {
    const tiers = { tiers: [{ key: 'basic', priceCents: 100 }] };
    expect(() => checkAppManifest({ product: { name: 'A', slug: 'a' }, billing: tiers })).not.toThrow();
    expect(() => checkAppManifest({ product: { name: 'B', slug: 'b' }, billing: tiers })).not.toThrow();
  });
});

describe('ManifestService + GET /api/public-config', () => {
  const before = process.env['MANIFEST_DIR'];
  afterEach(() => {
    if (before === undefined) delete process.env['MANIFEST_DIR'];
    else process.env['MANIFEST_DIR'] = before;
  });

  async function build(): Promise<{ s: ManifestService; c: PublicConfigController }> {
    const m = await Test.createTestingModule({
      controllers: [PublicConfigController],
      providers: [ManifestService],
    }).compile();
    return { s: m.get(ManifestService), c: m.get(PublicConfigController) };
  }

  it('nutzt MANIFEST_DIR und liefert Verwaltung und Apps', async () => {
    process.env['MANIFEST_DIR'] = EXAMPLE;
    const { s } = await build();
    expect(s.loadedFrom).toBe(EXAMPLE);
    expect(s.apps.map((a) => a.product.slug)).toEqual(['beispiel-app']);
    expect(s.app('beispiel-app')?.product.name).toBe('Beispiel-App');
    expect(s.app('gibt-es-nicht')).toBeUndefined();
    expect(s.appText('beispiel-app')).toContain('product:');
    expect(s.admin.billing.issuer.name).toBe('Example Company');
  });

  it('Kurzzugriffe ohne App-Kontext zeigen auf die Standard-App (erste nach Slug)', async () => {
    process.env['MANIFEST_DIR'] = tempDir({
      'admin.yaml': 'mail:\n  senderName: Verwaltung\n  senderAddress: v@example.com\n',
      'apps/zeta.yaml': APP('zeta'),
      'apps/alpha.yaml': APP('alpha', 'mail:\n  senderName: Absender Alpha\n'),
    });
    const { s } = await build();
    expect(s.defaultApp?.product.slug).toBe('alpha');
    expect(s.product.slug).toBe('alpha');
    expect(s.mail).toMatchObject({ senderName: 'Absender Alpha', senderAddress: 'v@example.com' });
    expect(s.provisioning).toBe(s.defaultApp!.provisioning);
  });

  it('fällt ohne Verzeichnis auf Vorgaben ohne App zurück', async () => {
    process.env['MANIFEST_DIR'] = '/nicht/da';
    const { s } = await build();
    expect(s.loadedFrom).toBeNull();
    expect(s.apps).toEqual([]);
    expect(s.defaultApp).toBeUndefined();
    expect(s.product.name).toBe(ADMIN_NAME_PRESET);
    expect(s.mail.senderName).toBe(ADMIN_NAME_PRESET);
    expect(s.displayName).toBe(ADMIN_NAME_PRESET);
    expect(s.bound).toBe(false);
  });

  it('public-config ohne eigenen Namen: Vorgabe, bound=false', async () => {
    process.env['MANIFEST_DIR'] = '/nicht/da';
    const { c } = await build();
    expect(await c.read()).toEqual({
      productName: ADMIN_NAME_PRESET,
      logoUrl: null,
      bound: false,
      accentColor: null,
      accentOnDark: null,
      hasLogo: false,
      hasLogoDark: false,
      hasIcon: false,
      hasIconDark: false,
      authMode: 'single',
    });
  });

  it('public-config mit ui.productName: Name der Verwaltung, bound=true', async () => {
    process.env['MANIFEST_DIR'] = tempDir({ 'admin.yaml': 'ui:\n  productName: Meine Verwaltung\n' });
    const { c } = await build();
    expect(await c.read()).toMatchObject({ productName: 'Meine Verwaltung', bound: true });
  });

  it.each(['Mein Produkt', ADMIN_NAME_PRESET, '   ', null])(
    'Platzhaltername %j gilt nicht als eigener Name',
    (name) => {
      expect(isBound(name)).toBe(false);
    },
  );

  it('der Name einer App benennt die Verwaltung nicht', async () => {
    process.env['MANIFEST_DIR'] = tempDir({ 'apps/a.yaml': APP('a') });
    const { c } = await build();
    expect(await c.read()).toMatchObject({ productName: ADMIN_NAME_PRESET, bound: false });
  });

  it('öffentlicher Endpunkt liefert nur den UI-Teil', async () => {
    process.env['MANIFEST_DIR'] = EXAMPLE;
    const { c } = await build();
    const response = await c.read();
    expect(Object.keys(response).sort()).toEqual(['accentColor', 'accentOnDark', 'authMode', 'bound', 'hasIcon', 'hasIconDark', 'hasLogo', 'hasLogoDark', 'logoUrl', 'productName']);
    expect(JSON.stringify(response)).not.toContain('billing@example.com');
  });

  it('ist im Controller-Metadatum unter public-config registriert, ohne Guard-Abhängigkeit', () => {
    expect(Reflect.getMetadata('path', PublicConfigController)).toBe('public-config');
  });
});
