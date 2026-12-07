import { useEffect, useState } from 'react';
import { AlertCircle, Loader2 } from 'lucide-react';
import { Button, Dialog, useToast } from '@saas-instant/ui';
import {
  fetchAppSettings,
  fetchSubscriptions,
  updateInstance,
  type InstanceVersion,
  type SecondFactorEvidence,
} from '../lib/api';
import { ApiError, errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { instanceHost } from '../lib/instance-address';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';

/**
 * Versionsbalken der Instanz-Karte: Hinweis auf eine neuere Version, „Jetzt updaten" mit Bestätigung und zweitem
 * Faktor, Fortschritt während des Updates und der Grund samt Verweis auf die Sicherung, wenn es scheiterte.
 * Den Ablauf selbst (Sicherung, Ausrollen, Rückweg) macht der Server; hier wird nur gestartet und nachgefragt.
 */
export function InstanceVersionBar({
  companyId,
  app,
  subscriptionId,
  subdomain,
  version,
  totpPossible,
  onChanged,
}: {
  companyId: string;
  /** Kennung der App bei Organisationen mit mehreren Abos. */
  app?: string;
  subscriptionId: string;
  subdomain: string;
  version: InstanceVersion;
  totpPossible: boolean;
  /** Nach dem Start: Karte neu laden, damit `running` und der Fortschritt erscheinen. */
  onChanged: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const evidenceState = useSecondFactorEvidence();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Nach einem gescheiterten Update: ausdrückliche Bestätigung (die Sicherung davor kann überschrieben werden). */
  const [acknowledged, setAcknowledged] = useState(false);
  /** Ob die Automatik für die App an ist; `null`, solange unbekannt (dann entfällt der Hinweis). */
  const [auto, setAuto] = useState<boolean | null>(null);

  const { deployed, latest, updateAvailable, state, message } = version;

  useEffect(() => {
    if (!updateAvailable) return;
    let gone = false;
    void Promise.all([fetchSubscriptions(companyId), fetchAppSettings()])
      .then(([subs, apps]) => {
        const slug = subs.find((s) => s.id === subscriptionId)?.appSlug;
        const found = apps.find((a) => a.slug === slug);
        if (!gone && found) setAuto(found.autoUpdate);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [updateAvailable, companyId, subscriptionId]);

  function close() {
    setConfirmOpen(false);
    setAcknowledged(false);
    setError(null);
    evidenceState.close();
  }

  async function start(evidence?: SecondFactorEvidence) {
    setLoading(true);
    setError(null);
    try {
      await (state === 'failed' ? updateInstance(companyId, evidence, app, true) : updateInstance(companyId, evidence, app));
      close();
      toast.show(t('components.instanceVersion.started'));
      onChanged();
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      const status = f instanceof ApiError ? f.status : 0;
      setError(
        errorText(
          f,
          status === 409
            ? t('components.instanceVersion.errorConflict')
            : status === 502
              ? t('components.instanceVersion.errorProvider')
              : t('components.instanceVersion.errorFallback'),
        ),
      );
    } finally {
      setLoading(false);
    }
  }

  if (state === 'running') {
    return (
      <div aria-live="polite" className="mb-4 flex items-start gap-3 rounded-lg border border-rahmen bg-flaeche-2 p-4">
        <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-leise" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-medium text-text">{t('components.instanceVersion.runningTitle')}</p>
          <p className="mt-0.5 break-words text-sm text-leise">
            {message ?? t('components.instanceVersion.runningDefault')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <>
      {state === 'failed' && (
        <div role="alert" className="mb-4 flex items-start gap-3 rounded-lg border border-einwand-rahmen bg-einwand-bg p-4">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-einwand-text" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-einwand-text">{t('components.instanceVersion.failedTitle')}</p>
            {message && <p className="mt-0.5 break-words text-sm text-einwand-text">{message}</p>}
            <p className="mt-1 text-sm text-einwand-text">{t('components.instanceVersion.failedHint')}</p>
          </div>
        </div>
      )}
      {updateAvailable && latest !== null && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-bedenken-rahmen bg-bedenken-bg p-4">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-bedenken-text">
              {deployed !== null
                ? t('components.instanceVersion.available', { deployed, latest })
                : t('components.instanceVersion.availableUnpinned', { latest })}
            </p>
            {auto !== null && (
              <p className="mt-0.5 text-sm text-bedenken-text">
                {auto ? t('components.instanceVersion.autoOn') : t('components.instanceVersion.autoOff')}
              </p>
            )}
          </div>
          <Button className="w-full sm:w-auto" onClick={() => setConfirmOpen(true)}>
            {t('components.instanceVersion.button')}
          </Button>
        </div>
      )}

      <Dialog
        open={confirmOpen && !evidenceState.open}
        title={t('components.instanceVersion.confirmTitle')}
        size="sm"
        onClose={() => {
          if (!loading) close();
        }}
        footer={
          <>
            <Button variant="ghost" type="button" onClick={close} disabled={loading}>
              {t('backup.restoreCancel')}
            </Button>
            <Button type="button" loading={loading} disabled={state === 'failed' && !acknowledged} onClick={() => void start()}>
              {t('components.instanceVersion.button')}
            </Button>
          </>
        }
      >
        <p className="text-sm text-text">
          {t('components.instanceVersion.confirmText', {
            subdomain: instanceHost(subdomain),
            latest: latest ?? t('components.instanceVersion.confirmNoLatest'),
          })}
        </p>
        {state === 'failed' && (
          <label className="mt-3 flex items-start gap-2 text-sm text-text">
            <input type="checkbox" className="mt-1" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
            <span>{t('components.instanceVersion.acknowledge')}</span>
          </label>
        )}
        {error !== null && (
          <p role="alert" className="mt-3 text-sm text-gefahr">
            {error}
          </p>
        )}
      </Dialog>

      <SecondFactorEvidenceDialog
        open={confirmOpen && evidenceState.open}
        title={t('components.instanceVersion.confirmTitle')}
        declaration={t('components.instanceVersion.evidence')}
        totpPossible={totpPossible}
        loading={loading}
        error={evidenceState.error}
        onCancel={close}
        onConfirm={(evidence) => void start(evidence)}
      />
    </>
  );
}
