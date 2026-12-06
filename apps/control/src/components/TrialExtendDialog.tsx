import { useState } from 'react';
import { datePlusDays, today } from '@saas-instant/shared';
import { Button, DateField, Dialog, InputField } from '@saas-instant/ui';
import { extendTrial, type Subscription, type TrialNotifyReason } from '../lib/api';
import { errorText } from '../lib/api-client';
import { formatDate } from '../utils/date';
import { useT } from '../i18n';

const STEPS = [7, 14, 30] as const;

const NOTIFY_REASON_KEY = {
  no_address: 'apps.notifyNoAddress',
  daily_limit: 'apps.notifyDailyLimit',
  already_sent: 'apps.notifyAlreadySent',
  send_failed: 'apps.notifySendFailed',
  not_configured: 'apps.notifyNotConfigured',
} as const satisfies Record<TrialNotifyReason, string>;

/** Testphase eines Abos von Hand verlängern. Die Begründung ist Pflicht und steht im Verlauf der Organisation. */
export function TrialExtendDialog({
  subscription,
  standardDays,
  onClose,
  onDone,
}: {
  /** Eine laufende Testphase mit Enddatum; der Aufrufer baut den Dialog nur dafür ein. */
  subscription: Subscription;
  /** Dauer einer neuen Testphase dieser App (Einstellungen → Apps → Ablauf); `null`, wenn unbekannt. */
  standardDays: number | null;
  onClose: () => void;
  /** `notifyIssue`: verständlicher Grund, wenn die gewünschte Mail an die Kundin nicht hinausging. */
  onDone: (changed: Subscription, notifyIssue: string | null) => void;
}) {
  const t = useT();
  const [choice, setChoice] = useState<number | 'date'>(14);
  const [until, setUntil] = useState('');
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(false);
  const [tried, setTried] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const current = subscription.trialEndsAt ?? today();
  const newEnd = choice === 'date' ? until : datePlusDays(current, choice);
  const dateWrong = choice === 'date' && (until === '' || until <= current || until <= today());
  const noteMissing = note.trim() === '';

  function close() {
    if (!loading) onClose();
  }

  async function submit() {
    setTried(true);
    if (dateWrong || noteMissing) {
      // Fokus aufs erste fehlerhafte Feld.
      document.getElementById(dateWrong ? 'trial-until' : 'trial-note')?.focus();
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await extendTrial(subscription.id, newEnd, note.trim(), notify);
      const reason = result.notifyReason;
      onDone(result, notify && result.notified === false ? t(NOTIFY_REASON_KEY[reason ?? 'send_failed']) : null);
    } catch (f) {
      setError(errorText(f, t('apps.extendFailed')));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog
      open
      title={t('apps.extendTitle')}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={loading}>
            {t('apps.cancel')}
          </Button>
          <Button form="trial-extend" type="submit" loading={loading}>
            {t('apps.extendSubmit')}
          </Button>
        </>
      }
    >
      <form
        id="trial-extend"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="mb-3 text-sm text-leise">{subscription.appName}</p>
        <dl className="mb-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-leise">{t('apps.extendCurrent')}</dt>
          <dd className="ziffern-tabellarisch font-medium text-text">{formatDate(current)}</dd>
          {standardDays !== null && (
            <>
              <dt className="text-leise">{t('apps.extendDefault', { name: subscription.appName })}</dt>
              <dd className="text-text">{t('apps.extendDefaultDays', { days: standardDays })}</dd>
            </>
          )}
        </dl>
        <fieldset className="mb-3">
          <legend className="mb-1 text-sm font-medium text-text">{t('apps.extendBy')}</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            {STEPS.map((days) => (
              <label key={days} className="flex min-h-11 items-center gap-2 text-sm text-text lg:min-h-8">
                <input
                  type="radio"
                  name="trial-step"
                  checked={choice === days}
                  onChange={() => setChoice(days)}
                />
                {t('apps.extendDays', { days })}
              </label>
            ))}
            <label className="flex min-h-11 items-center gap-2 text-sm text-text lg:min-h-8">
              <input
                type="radio"
                name="trial-step"
                checked={choice === 'date'}
                onChange={() => setChoice('date')}
              />
              {t('apps.extendUntil')}
            </label>
          </div>
        </fieldset>
        {choice === 'date' && (
          <DateField
            id="trial-until"
            label={t('apps.extendUntilLabel')}
            value={until}
            min={datePlusDays(current, 1)}
            onChange={setUntil}
            error={tried && dateWrong ? t('apps.extendNeedDate') : undefined}
          />
        )}
        {newEnd !== '' && !dateWrong && (
          <p className="mb-4 text-sm text-text">
            {t('apps.extendNewEnd', { date: formatDate(newEnd) })}
          </p>
        )}
        <InputField
          id="trial-note"
          label={t('apps.extendNote')}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          helperText={t('apps.extendNoteHelp')}
          error={tried && noteMissing ? t('apps.extendNeedNote') : undefined}
          maxLength={4000}
        />
        <label className="mt-3 flex min-h-11 items-start gap-2 text-sm text-text lg:min-h-0">
          <input
            type="checkbox"
            className="mt-1"
            checked={notify}
            onChange={(e) => setNotify(e.target.checked)}
          />
          {t('apps.extendNotify')}
        </label>
        {error && (
          <p role="alert" className="text-sm text-gefahr">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
