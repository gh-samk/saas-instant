import { useState } from 'react';
import { Button, Card, useToast } from '@saas-instant/ui';
import { saveAppSettings, type AppSettings, type SecondFactorEvidence } from '../lib/api';
import { errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';

/** 2 bis 6 Zeichen, Großbuchstaben A–Z und Ziffern 0–9 (wie der Server). */
const PREFIX_FORMAT = /^[A-Z0-9]{2,6}$/;

/** Reiter „Rechnungen": das Kürzel des Nummernkreises (`TER-2026-0001`). Nach der ersten Rechnung gesperrt. */
export function AppInvoiceTab({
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
  const [prefix, setPrefix] = useState(app.invoicePrefix ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const locked = app.invoicePrefixLocked === true;
  const invalid = prefix !== '' && !PREFIX_FORMAT.test(prefix);
  const unchanged = prefix === (app.invoicePrefix ?? '');

  async function save(evidence?: SecondFactorEvidence) {
    setSaving(true);
    setError(null);
    try {
      const saved = await saveAppSettings(app.slug, { invoicePrefix: prefix }, evidence);
      evidenceState.close();
      onSaved(saved);
      toast.show(t('apps.invoicePrefixSaved'));
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      evidenceState.close();
      setError(errorText(f, t('apps.invoicePrefixFailed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold text-text">{t('apps.invoiceTitle')}</h2>
      <p className="mt-1 max-w-2xl text-sm text-leise">{t('apps.invoiceIntro')}</p>

      <div className="mt-4">
        <label htmlFor="app-invoice-prefix" className="font-medium text-text">
          {t('apps.invoicePrefixLabel')}
        </label>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <input
            id="app-invoice-prefix"
            type="text"
            value={prefix}
            maxLength={6}
            disabled={locked}
            onChange={(e) => setPrefix(e.target.value.toUpperCase())}
            aria-invalid={invalid ? true : undefined}
            aria-describedby="app-invoice-prefix-hint"
            className="ziffern-tabellarisch w-32 rounded-lg border border-rahmen-ui bg-flaeche px-3 py-2 text-text focus:border-primaer disabled:bg-flaeche-3"
          />
          <span className="ziffern-tabellarisch text-sm text-leise">
            {t('apps.invoicePrefixExample', { prefix: prefix === '' || invalid ? 'XXX' : prefix })}
          </span>
        </div>
        <p id="app-invoice-prefix-hint" className={`mt-1 text-sm ${invalid ? 'text-gefahr' : 'text-leise'}`}>
          {locked
            ? t('apps.invoicePrefixLocked')
            : app.invoicePrefix === null || app.invoicePrefix === undefined
              ? t('apps.invoicePrefixMissing')
              : t('apps.invoicePrefixHint')}
        </p>
      </div>

      {error !== null && (
        <p role="alert" className="mt-3 text-sm text-gefahr">
          {error}
        </p>
      )}

      {!locked && (
        <div className="mt-4">
          <Button
            variant="primary"
            loading={saving}
            disabled={invalid || unchanged || prefix === ''}
            onClick={() => void save()}
          >
            {t('apps.invoicePrefixSave')}
          </Button>
        </div>
      )}

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('apps.invoicePrefixSaveTitle')}
        declaration={t('apps.invoicePrefixDeclaration')}
        totpPossible={totpPossible}
        loading={saving}
        error={evidenceState.error}
        onCancel={evidenceState.close}
        onConfirm={(evidence) => void save(evidence)}
      />
    </Card>
  );
}
