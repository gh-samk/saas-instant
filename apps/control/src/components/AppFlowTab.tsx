import { useState } from 'react';
import { Pause, Archive } from 'lucide-react';
import { Card, Switch, useToast } from '@saas-instant/ui';
import { saveAppSettings, type AppSettings, type SecondFactorEvidence } from '../lib/api';
import { errorText } from '../lib/api-client';
import { COMPANY_STATUS } from '../lib/company-status';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { useDirtyState, useUnsavedChanges } from '../lib/unsaved-changes';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';
import { StickySaveBar } from './StickySaveBar';

interface FlowForm {
  demo: boolean;
  days: string;
}

const formFrom = (app: AppSettings): FlowForm => ({ demo: app.demoEnabled, days: String(app.trialDays) });

/** Ganze Tage von 1 bis 365 (wie der Server); sonst `null`. */
function daysFrom(text: string): number | null {
  if (!/^\d{1,3}$/.test(text.trim())) return null;
  const days = Number(text);
  return days >= 1 && days <= 365 ? days : null;
}

/** Reiter „Ablauf": Phasen der App, Demo an/aus, Dauer der Testphase. */
export function AppFlowTab({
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
  const [form, setForm] = useState<FlowForm>(() => formFrom(app));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { dirty, isDirty, markSaved } = useDirtyState(form);
  useUnsavedChanges(isDirty);

  const days = daysFrom(form.days);
  const daysError = days === null ? t('apps.trialInvalid') : undefined;

  async function save(evidence?: SecondFactorEvidence) {
    if (days === null) {
      setError(t('apps.trialInvalid'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await saveAppSettings(app.slug, { demoEnabled: form.demo, trialDays: days }, evidence);
      evidenceState.close();
      const next = formFrom(saved);
      setForm(next);
      markSaved(() => next);
      onSaved(saved);
      toast.show(t('apps.flowSaved'));
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      evidenceState.close();
      setError(errorText(f, t('apps.flowSaveFailed')));
    } finally {
      setSaving(false);
    }
  }

  // Die Phasen dieser App in ihrer Reihenfolge; die Demo steht nur da, wenn sie an ist.
  const steps: { label: string; note?: string }[] = [
    { label: COMPANY_STATUS.inquiry.label },
    ...(form.demo ? [{ label: COMPANY_STATUS.demo.label, note: t('apps.phaseOnlyIfOn') }] : []),
    {
      label: COMPANY_STATUS.trial.label,
      note: days === null ? undefined : t('apps.phaseTrialDays', { days }),
    },
    { label: COMPANY_STATUS.paying.label },
    { label: COMPANY_STATUS.paused.label, note: t('apps.phaseAuto') },
    { label: COMPANY_STATUS.ended.label, note: t('apps.phaseAuto') },
  ];

  return (
    <div className="flex flex-col gap-4">
      <Card className="p-5">
        <h2 className="text-base font-semibold text-text">{t('apps.flowTitle')}</h2>
        <ol aria-label={t('apps.phasesLabel')} className="mt-3 flex flex-wrap gap-2">
          {steps.map((step, index) => (
            <li
              key={step.label}
              className="flex items-center gap-2 rounded-lg border border-rahmen bg-flaeche-2 px-3 py-1.5 text-sm"
            >
              <span aria-hidden="true" className="ziffern-tabellarisch text-leise">
                {index + 1}
              </span>
              <span className="font-medium text-text">{step.label}</span>
              {step.note && <span className="text-leise">{step.note}</span>}
            </li>
          ))}
        </ol>

        <div className="mt-5 flex flex-col divide-y divide-rahmen border-t border-rahmen">
          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-text">
                {t('apps.demoLabel')}
              </p>
              <p className="mt-0.5 max-w-xl text-sm text-leise">{t('apps.demoHint', { name: app.name })}</p>
            </div>
            <Switch
              on={form.demo}
              onToggle={(demo) => setForm((f) => ({ ...f, demo }))}
              label={t('apps.demoLabel')}
            />
          </div>
          <div className="flex flex-wrap items-start justify-between gap-4 py-4">
            <div>
              <label htmlFor="app-trial-days" className="font-medium text-text">
                {t('apps.trialLabel')}
              </label>
              <p className="mt-0.5 max-w-xl text-sm text-leise">{t('apps.trialHint')}</p>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <input
                  id="app-trial-days"
                  type="text"
                  inputMode="numeric"
                  value={form.days}
                  onChange={(e) => setForm((f) => ({ ...f, days: e.target.value }))}
                  aria-invalid={daysError ? true : undefined}
                  aria-describedby={daysError ? 'app-trial-days-error' : undefined}
                  className="ziffern-tabellarisch w-24 rounded-lg border border-rahmen-ui bg-flaeche px-3 py-2 text-right text-text focus:border-primaer"
                />
                <span className="text-sm text-leise">{t('apps.trialUnit')}</span>
              </div>
              {daysError && (
                <p id="app-trial-days-error" role="alert" className="mt-1 text-sm text-gefahr">
                  {daysError}
                </p>
              )}
            </div>
          </div>
        </div>
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        <Card className="p-5">
          <h2 className="flex items-center gap-2 text-base font-semibold text-text">
            <Pause className="h-4 w-4 text-bedenken-text" aria-hidden="true" />
            {t('apps.pausedTitle')}
          </h2>
          <p className="mt-2 text-sm text-leise">{t('apps.pausedText')}</p>
        </Card>
        <Card className="p-5">
          <h2 className="flex items-center gap-2 text-base font-semibold text-text">
            <Archive className="h-4 w-4 text-leise" aria-hidden="true" />
            {t('apps.archivedTitle')}
          </h2>
          <p className="mt-2 text-sm text-leise">{t('apps.archivedText')}</p>
        </Card>
      </div>

      <StickySaveBar
        dirty={dirty}
        saving={saving}
        error={error}
        label={t('apps.flowSaveBar')}
        onSave={() => save()}
        onDiscard={() => {
          setForm(formFrom(app));
          setError(null);
        }}
      />
      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('apps.flowSaveTitle')}
        declaration={t('apps.flowSaveDeclaration')}
        totpPossible={totpPossible}
        loading={saving}
        error={evidenceState.error}
        onCancel={evidenceState.close}
        onConfirm={(evidence) => void save(evidence)}
      />
    </div>
  );
}
