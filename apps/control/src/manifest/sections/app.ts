import { isObject, numberField, sectionAsObject, textField, type ErrorList } from '../validation';

/**
 * Kennzahl, die eine App liefert; der Abruf übernimmt nur deklarierte
 * Schlüssel mit passendem Typ. `count` = ganze Zahl ≥ 0, `number` = beliebige
 * endliche Zahl, `percent` = 0 bis 100, `date` = `YYYY-MM-DD`, `text` = kurzer Text.
 */
export const METRIC_TYPES = ['count', 'number', 'percent', 'date', 'text'] as const;
export type MetricType = (typeof METRIC_TYPES)[number];

export interface MetricManifest {
  key: string;
  title: string;
  type: MetricType;
}

/**
 * Abschnitt `app` eines App-Manifests: Startwerte für den Ablauf. `demoEnabled`
 * und `trialDays` gelten nur beim ersten Anlegen der App in der Datenbank;
 * danach gehören sie der Verwaltung (wie die Preise).
 */
export interface AppSettingsManifest {
  demoEnabled: boolean;
  trialDays: number;
  metrics: MetricManifest[];
}

export const APP_SETTINGS_PRESET: AppSettingsManifest = {
  demoEnabled: false,
  trialDays: 14,
  metrics: [],
};

function flag(o: Record<string, unknown>, key: string, path: string, preset: boolean, error: ErrorList): boolean {
  const w = o[key];
  if (w === undefined || w === null) return preset;
  if (typeof w !== 'boolean') {
    error.push(`${path}.${key}: muss true oder false sein`);
    return preset;
  }
  return w;
}

function checkMetrics(raw: unknown, error: ErrorList): MetricManifest[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    error.push('app.metrics: muss eine Liste sein');
    return [];
  }
  const seen = new Set<string>();
  const metrics: MetricManifest[] = [];
  raw.forEach((m: unknown, i: number) => {
    const path = `app.metrics[${i}]`;
    if (!isObject(m)) {
      error.push(`${path}: muss ein Objekt sein`);
      return;
    }
    for (const field of ['key', 'title', 'type']) {
      if (m[field] === undefined || m[field] === null) error.push(`${path}.${field}: fehlt`);
    }
    const key = textField(m, 'key', path, '', error, {
      pattern: /^[a-z][a-z0-9_]*$/,
      patternHint: 'nur Kleinbuchstaben, Ziffern und Unterstrich, beginnt mit einem Buchstaben',
    });
    if (key !== '' && seen.has(key)) error.push(`${path}.key: "${key}" kommt doppelt vor`);
    seen.add(key);
    const title = textField(m, 'title', path, '', error, { notEmpty: true });
    const type = textField(m, 'type', path, 'number', error);
    if (!(METRIC_TYPES as readonly string[]).includes(type)) {
      error.push(`${path}.type: "${type}" ist unbekannt (erlaubt: ${METRIC_TYPES.join(', ')})`);
    }
    metrics.push({ key, title, type: type as MetricType });
  });
  return metrics;
}

export function checkAppSettings(raw: unknown, error: ErrorList): AppSettingsManifest {
  const o = sectionAsObject(raw, 'app', error);
  const demo = sectionAsObject(o['demo'], 'app.demo', error);
  const trial = sectionAsObject(o['trial'], 'app.trial', error);
  const trialDays = numberField(trial, 'days', 'app.trial', APP_SETTINGS_PRESET.trialDays, error, 1);
  if (!Number.isInteger(trialDays)) error.push('app.trial.days: muss eine ganze Zahl sein');
  return {
    demoEnabled: flag(demo, 'enabled', 'app.demo', APP_SETTINGS_PRESET.demoEnabled, error),
    trialDays,
    metrics: checkMetrics(o['metrics'], error),
  };
}
