import { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import { Dialog, InputField, Button } from '@saas-instant/ui';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';
import { errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { sendNotice, type NoticeInput, type SecondFactorEvidence } from '../lib/api';
import { useT } from '../i18n';

/**
 * Das Wort, das getippt werden muss.
 *
 * Es geht NICHT an den Server: Die globale `ValidationPipe` läuft mit `forbidNonWhitelisted`, ein zusätzliches Feld ergäbe
 * eine 400. Das Wort schützt gegen den versehentlichen Klick, der zweite Faktor gegen die fremde Hand — und nur der
 * `SecondFactorGuard` ist die serverseitige Garantie.
 */
export const SEND_CONFIRMATION = 'versenden';

function Row({ yes, children }: { yes: boolean; children: string }) {
  const Icon = yes ? Check : X;
  return (
    <li className="flex items-start gap-2">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${yes ? 'text-beschluss-text' : 'text-leise'}`} aria-hidden="true" />
      <span className="min-w-0 text-sm text-text">{children}</span>
    </li>
  );
}

/**
 * Der unumkehrbare Schritt: Eine verschickte Mitteilung holt niemand zurück. Der Dialog trennt „das passiert" von „das
 * passiert nicht", verlangt das Wort und den zweiten Faktor. Der Nachweis-Dialog steht im Baum NACH diesem, damit er
 * darüberliegt (beide tragen `z-50`, entscheidend ist die Reihenfolge im DOM).
 */
export function BroadcastSendDialog({
  open,
  input,
  appName,
  recipientCount,
  previewToken,
  totpPossible,
  onClose,
  onEnqueued,
}: {
  open: boolean;
  input: NoticeInput;
  appName: string;
  /** Die Zahl aus der Vorschau, die der Person gezeigt wurde. */
  recipientCount: number;
  /** Das Token dieser Vorschau: der Server schickt nur ab, was zu ihr passt. */
  previewToken: string;
  totpPossible: boolean;
  onClose: () => void;
  onEnqueued: (count: number, already: boolean) => void;
}) {
  const t = useT();
  const [confirmation, setConfirmation] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const evidenceState = useSecondFactorEvidence();
  const { close: evidenceClose } = evidenceState;

  useEffect(() => {
    if (!open) return;
    setConfirmation('');
    setError(null);
    evidenceClose();
    // Die STABILE Rückruffunktion, nicht die ganze Lage — sonst machte der Effekt den Nachweis-Dialog sofort wieder zu.
  }, [open, evidenceClose]);

  const matches = confirmation.trim() === SEND_CONFIRMATION;

  async function enqueue(evidence?: SecondFactorEvidence) {
    setLoading(true);
    setError(null);
    try {
      const result = await sendNotice(input, previewToken, evidence);
      evidenceState.close();
      onEnqueued(result.enqueued, result.alreadyEnqueued);
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      setError(errorText(f, t('components.noticeSendDialog.text')));
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Dialog
        open={open}
        title={t('components.noticeSendDialog.title')}
        size="lg"
        onClose={() => {
          if (!loading) onClose();
        }}
        footer={
          <>
            <Button variant="ghost" onClick={onClose} disabled={loading}>
              {t('components.noticeSendDialog.cancel')}
            </Button>
            <Button form="mitteilung-versand-formular" type="submit" variant="danger" loading={loading} disabled={!matches}>
              {t('components.noticeSendDialog.submit')}
            </Button>
          </>
        }
      >
        <form
          id="mitteilung-versand-formular"
          onSubmit={(ev) => {
            ev.preventDefault();
            void enqueue();
          }}
          noValidate
        >
          <div className="mb-4 rounded-lg border-2 border-primaer bg-primaer-soft p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-primaer-softtext">
              {t('components.noticeSendDialog.check')}
            </p>
            <dl className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-sm text-leise">{t('components.noticeSendDialog.app')}</dt>
                <dd className="break-words text-sm font-medium text-text">{appName}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-sm text-leise">{t('components.noticeSendDialog.subject')}</dt>
                <dd className="break-words text-sm font-medium text-text">{input.subject}</dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-sm text-leise">{t('components.noticeSendDialog.count')}</dt>
                <dd className="ziffern-tabellarisch text-sm font-medium text-text">{recipientCount}</dd>
                <dd className="text-sm text-leise">{t('components.noticeSendDialog.countNote')}</dd>
              </div>
            </dl>
          </div>

          <p className="text-sm font-semibold text-text">{t('components.noticeSendDialog.does')}</p>
          <ul className="mt-2 space-y-1.5">
            <Row yes>{t('components.noticeSendDialog.does1')}</Row>
            <Row yes>{t('components.noticeSendDialog.does2')}</Row>
            <Row yes>{t('components.noticeSendDialog.does3')}</Row>
            <Row yes>{t('components.noticeSendDialog.does4')}</Row>
          </ul>

          <p className="mt-4 text-sm font-semibold text-text">{t('components.noticeSendDialog.doesNot')}</p>
          <ul className="mt-2 space-y-1.5">
            <Row yes={false}>{t('components.noticeSendDialog.doesNot1')}</Row>
            <Row yes={false}>{t('components.noticeSendDialog.doesNot2')}</Row>
            <Row yes={false}>{t('components.noticeSendDialog.doesNot3')}</Row>
            <Row yes={false}>{t('components.noticeSendDialog.doesNot4')}</Row>
          </ul>

          <div className="mt-4">
            <InputField
              id="versand-bestaetigung"
              name="versand-bestaetigung"
              label={t('components.noticeSendDialog.label', { word: SEND_CONFIRMATION })}
              autoComplete="off"
              value={confirmation}
              onChange={(ev) => setConfirmation(ev.target.value)}
              disabled={loading}
              error={confirmation.trim() !== '' && !matches ? t('components.noticeSendDialog.error') : undefined}
            />
          </div>

          {error && (
            <div role="alert">
              <p className="text-sm text-gefahr">{error}</p>
            </div>
          )}
        </form>
      </Dialog>

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('components.noticeSendDialog.title')}
        declaration={t('components.noticeSendDialog.declaration')}
        totpPossible={totpPossible}
        loading={loading}
        error={evidenceState.error}
        onCancel={evidenceState.close}
        onConfirm={(evidence) => void enqueue(evidence)}
      />
    </>
  );
}
