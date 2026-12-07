import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button, Card, Switch, useToast } from '@saas-instant/ui';
import {
  checkAppVersions,
  fetchAppSettings,
  saveAppSettings,
  type AppSettings,
  type SecondFactorEvidence,
} from '../lib/api';
import { errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { formatDate } from '../utils/date';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';

/** Reiter „Updates": neueste Version, veraltete Instanzen, „Jetzt prüfen" und der Schalter für die nächtliche Automatik. */
export function AppUpdatesTab({
  app,
  totpPossible,
  onSaved,
}: {
  app: AppSettings;
  totpPossible: boolean;
  onSaved: (app: AppSettings) => void;
}) {
  const t = useT();
  const toast = useToast();
  const evidenceState = useSecondFactorEvidence();
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Der gewünschte Schalterwert, solange der zweite Faktor noch aussteht. */
  const [wanted, setWanted] = useState<boolean | null>(null);

  async function check() {
    setChecking(true);
    setError(null);
    try {
      const result = await checkAppVersions(app.slug);
      // Neu laden: die Zahl der veralteten Instanzen hängt an der neuen Version.
      const fresh = (await fetchAppSettings()).find((a) => a.slug === app.slug);
      onSaved(fresh ?? { ...app, latestVersion: result.latest, latestVersionCheckedAt: result.checkedAt });
      toast.show(
        result.latest ? t('apps.updatesCheckDone', { version: result.latest }) : t('apps.updatesCheckNone'),
      );
    } catch (f) {
      setError(errorText(f, t('apps.updatesCheckFailed')));
    } finally {
      setChecking(false);
    }
  }

  async function toggle(next: boolean, evidence?: SecondFactorEvidence) {
    setSaving(true);
    setError(null);
    setWanted(next);
    try {
      onSaved(await saveAppSettings(app.slug, { autoUpdate: next }, evidence));
      evidenceState.close();
      setWanted(null);
      toast.show(t('apps.autoUpdateSaved'));
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      evidenceState.close();
      setWanted(null);
      setError(errorText(f, t('apps.autoUpdateFailed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold text-text">{t('apps.updatesTitle')}</h2>
      <p className="mt-1 max-w-2xl text-sm text-leise">{t('apps.updatesIntro')}</p>

      <dl className="mt-4 grid gap-4 sm:grid-cols-3">
        <div>
          <dt className="text-sm text-leise">{t('apps.updatesLatest')}</dt>
          <dd className="ziffern-tabellarisch font-medium text-text">
            {app.latestVersion ?? t('apps.updatesLatestNone')}
          </dd>
        </div>
        <div>
          <dt className="text-sm text-leise">{t('apps.updatesCheckedAt')}</dt>
          <dd className="ziffern-tabellarisch font-medium text-text">
            {app.latestVersionCheckedAt ? formatDate(app.latestVersionCheckedAt) : t('apps.updatesNeverChecked')}
          </dd>
        </div>
        <div>
          <dt className="text-sm text-leise">{t('apps.updatesOutdated')}</dt>
          <dd className="ziffern-tabellarisch font-medium text-text">
            {t('apps.updatesOutdatedCount', { count: app.outdatedInstances })}
          </dd>
        </div>
      </dl>

      <div className="mt-4">
        <Button variant="secondary" loading={checking} onClick={() => void check()}>
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t('apps.updatesCheck')}
        </Button>
      </div>

      <div className="mt-5 flex items-start justify-between gap-4 border-t border-rahmen pt-4">
        <div>
          <p className="font-medium text-text">{t('apps.autoUpdateLabel')}</p>
          <p className="mt-0.5 max-w-xl text-sm text-leise">{t('apps.autoUpdateHint')}</p>
        </div>
        <Switch
          on={app.autoUpdate}
          onToggle={(next) => void toggle(next)}
          label={t('apps.autoUpdateLabel')}
          disabled={saving}
        />
      </div>

      {error !== null && (
        <p role="alert" className="mt-3 text-sm text-gefahr">
          {error}
        </p>
      )}

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('apps.autoUpdateTitle')}
        declaration={t('apps.autoUpdateDeclaration')}
        totpPossible={totpPossible}
        loading={saving}
        error={evidenceState.error}
        onCancel={() => {
          evidenceState.close();
          setWanted(null);
        }}
        onConfirm={(evidence) => wanted !== null && void toggle(wanted, evidence)}
      />
    </Card>
  );
}
