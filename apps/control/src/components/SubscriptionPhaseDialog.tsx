import { useState } from 'react';
import { Button, Dialog, Select } from '@saas-instant/ui';
import {
  addNote,
  updateSubscription,
  type CompanyStatus,
  type Subscription,
} from '../lib/api';
import { errorText } from '../lib/api-client';
import { COMPANY_STATUS, STATUS_ORDER } from '../lib/company-status';
import { useT } from '../i18n';
import { PriceTierField, useActiveTiers } from './PriceTierField';

/** Von Hand erlaubte Ziele eines pausierten Abos (die aktuelle Phase bleibt zur Anzeige in der Liste). */
const PAUSED_TARGETS: readonly CompanyStatus[] = ['paused', 'ended', 'exempt'];

/**
 * Phasenwechsel EINES Abos. Die Regeln liegen im Server (kein Wechsel auf dieselbe
 * Phase, kein Wechsel während einer Freigabe, Demo nur wenn die App sie anbietet,
 * Pause nur automatisch, von Hand aus der Pause nur Archiviert oder Befreit); die Oberfläche zeigt
 * dessen Antwort verständlich an. Beitragsbefreit gibt es nur von Hand — dieser
 * Dialog IST die Handarbeit.
 */
export function SubscriptionPhaseDialog({
  subscription,
  demoEnabled,
  onClose,
  onDone,
}: {
  subscription: Subscription;
  /** Bietet die App eine Demo an? Unbekannt: ja (der Server entscheidet). */
  demoEnabled: boolean;
  onClose: () => void;
  onDone: (changed: Subscription, noteFailed: boolean) => void;
}) {
  const t = useT();
  const [phase, setPhase] = useState<CompanyStatus>(subscription.phase);
  const [reason, setReason] = useState('');
  const [tier, setTier] = useState('');
  const [tried, setTried] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Zahlend braucht eine aktive Preisstufe, außer ein abweichender Betrag ersetzt sie.
  const archivedTier = subscription.priceTier !== null && subscription.priceTierActive === false;
  const needsTier =
    phase === 'paying' && !subscription.customAmountSet && (subscription.priceTier === null || archivedTier);
  // „Pausiert“ setzt und hebt nur das System auf (Rechnung überfällig beziehungsweise bezahlt).
  const wasPaused = subscription.phase === 'paused';
  const { tiers, failed: tiersFailed } = useActiveTiers(subscription.appSlug, needsTier);
  const noTiers = needsTier && tiers !== null && tiers.length === 0;

  function close() {
    if (!loading) onClose();
  }

  async function submit() {
    if (needsTier && tier === '') {
      setTried(true);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const changed = await updateSubscription(subscription.id, needsTier ? { phase, priceTier: tier } : { phase });
      let noteFailed = false;
      if (reason.trim() !== '') {
        // Die Phase ist gewechselt; scheitert nur die Notiz, ist das kein Gesamtfehler, aber es wird gesagt.
        await addNote(subscription.companyId, reason.trim()).catch(() => {
          noteFailed = true;
        });
      }
      onDone(changed, noteFailed);
    } catch (f) {
      setError(errorText(f, t('apps.phaseFailed')));
    } finally {
      setLoading(false);
    }
  }

  const ended = phase === 'ended';
  const hint =
    phase === 'exempt'
      ? t('apps.phaseExemptHint')
      : ended
        ? t('apps.phaseEndedHint')
        : null;

  return (
    <Dialog
      open
      title={t('apps.phaseTitle')}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={loading}>
            {t('apps.cancel')}
          </Button>
          <Button
            form="subscription-phase"
            type="submit"
            variant={ended ? 'danger' : 'primary'}
            loading={loading}
            disabled={phase === subscription.phase || noTiers || (needsTier && tiersFailed)}
          >
            {ended ? t('apps.phaseSubmitEnded') : t('apps.phaseSubmit')}
          </Button>
        </>
      }
    >
      <form
        id="subscription-phase"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="mb-3 text-sm text-leise">
          {t('apps.phaseCurrent', {
            name: subscription.appName,
            phase: COMPANY_STATUS[subscription.phase].label,
          })}
        </p>
        <label htmlFor="subscription-new-phase" className="mb-1 block text-sm font-medium text-text">
          {t('apps.phaseNew')}
        </label>
        <Select
          id="subscription-new-phase"
          value={phase}
          onChange={(e) => setPhase(e.target.value as CompanyStatus)}
        >
          {STATUS_ORDER.filter((p) => (wasPaused ? PAUSED_TARGETS.includes(p) : p !== 'paused')).map((p) => (
            <option key={p} value={p} disabled={p === subscription.phase || (p === 'demo' && !demoEnabled)}>
              {COMPANY_STATUS[p].label}
              {p === 'demo' && !demoEnabled ? t('apps.phaseDemoOff') : ''}
            </option>
          ))}
        </Select>
        {wasPaused && <p className="mt-3 text-sm text-leise">{t('apps.phasePausedAuto')}</p>}
        {hint && <p className="mt-3 text-sm text-leise">{hint}</p>}
        {needsTier && (
          <div className="mt-4">
            <PriceTierField
              id="subscription-phase-tier"
              appSlug={subscription.appSlug}
              tiers={tiers}
              failed={tiersFailed}
              value={tier}
              onChange={setTier}
              invalid={tried}
              archived={archivedTier}
            />
          </div>
        )}

        <label htmlFor="subscription-reason" className="mb-1 mt-4 block text-sm font-medium text-text">
          {t('apps.phaseReason')}
        </label>
        <textarea
          id="subscription-reason"
          rows={2}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t('apps.phaseReasonPlaceholder')}
          className="w-full rounded-lg border border-rahmen-ui bg-flaeche px-3 py-2 text-sm text-text placeholder:text-still focus:border-primaer"
        />
        {error && (
          <p role="alert" className="mt-3 text-sm text-gefahr">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
