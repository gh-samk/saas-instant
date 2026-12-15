import { useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import { Button, Card, InputField, useToast } from '@saas-instant/ui';
import { checkAppContract, fetchAppSettings, type AppSettings, type SecondFactorEvidence } from '../lib/api';
import { errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { formatDate } from '../utils/date';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';

/**
 * Reiter „Vertrag" (nur für Apps mit Instanz-Vertrag 2): Probe-Instanz eintragen, „Vertrag prüfen", Ergebnisliste.
 * Der Abgleich der Organisationsdaten läuft für die App erst nach bestandener Prüfung. Adresse, Token und Schlüssel
 * werden nicht gespeichert, nur das Ergebnis.
 */
export function AppContractTab({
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
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [signingKey, setSigningKey] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(evidence?: SecondFactorEvidence) {
    setRunning(true);
    setError(null);
    try {
      const result = await checkAppContract(app.slug, { url: url.trim(), token: token.trim(), signingKey: signingKey.trim() }, evidence);
      evidenceState.close();
      const fresh = (await fetchAppSettings()).find((a) => a.slug === app.slug);
      onSaved(fresh ?? { ...app, contract: { ...app.contract, passed: result.passed, checkedAt: result.checkedAt, checks: result.checks } });
      toast.show(result.passed ? t('apps.contractPassed') : t('apps.contractFailed'));
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      evidenceState.close();
      setError(errorText(f, t('apps.contractError')));
    } finally {
      setRunning(false);
    }
  }

  const { passed, checkedAt, checks } = app.contract;
  const ready = url.trim() !== '' && token.trim() !== '' && signingKey.trim() !== '';

  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold text-text">{t('apps.contractTitle')}</h2>
      <p className="mt-1 max-w-2xl text-sm text-leise">{t('apps.contractIntro')}</p>

      <p className="mt-4 text-sm text-text" role="status">
        {passed === null
          ? t('apps.contractNever')
          : passed
            ? checkedAt
              ? t('apps.contractStatusPassed', { date: formatDate(checkedAt) })
              : t('apps.contractStatusPassedNoDate')
            : checkedAt
              ? t('apps.contractStatusFailed', { date: formatDate(checkedAt) })
              : t('apps.contractStatusFailedNoDate')}
      </p>
      {checks.length > 0 && (
        <ul className="mt-2 space-y-1" aria-label={t('apps.contractResults')}>
          {checks.map((item) => (
            <li key={item.check} className="flex items-start gap-2 text-sm text-text">
              {item.ok ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primaer" aria-hidden="true" />
              ) : (
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-gefahr" aria-hidden="true" />
              )}
              <span>
                <span className="font-medium">{t(`apps.contractCheck_${item.check}`)}</span>
                {': '}
                {item.ok ? t('apps.contractOk') : t('apps.contractMissing')} – {item.detail}
              </span>
            </li>
          ))}
        </ul>
      )}

      <form
        className="mt-5 max-w-xl border-t border-rahmen pt-4"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <InputField label={t('apps.contractUrl')} name="probe-url" type="url" placeholder="https://probe.example.com" value={url} onChange={(e) => setUrl(e.target.value)} />
        <InputField label={t('apps.contractToken')} name="probe-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
        <InputField label={t('apps.contractKey')} name="probe-key" type="password" autoComplete="off" helperText={t('apps.contractKeyHint')} value={signingKey} onChange={(e) => setSigningKey(e.target.value)} />
        <Button type="submit" loading={running} disabled={!ready}>
          {t('apps.contractRun')}
        </Button>
        {error !== null && (
          <p role="alert" className="mt-3 text-sm text-gefahr">
            {error}
          </p>
        )}
      </form>

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('apps.contractRun')}
        declaration={t('apps.contractDeclaration')}
        totpPossible={totpPossible}
        loading={running}
        error={evidenceState.error}
        onCancel={() => evidenceState.close()}
        onConfirm={(evidence) => void run(evidence)}
      />
    </Card>
  );
}
