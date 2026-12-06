import { useState, type ReactNode } from 'react';
import { Copy, KeyRound, RefreshCw } from 'lucide-react';
import { Button, Card, Dialog, IconButton, NoticeBar, useToast } from '@saas-instant/ui';
import { rotateInquiryKey, type AppSettings, type SecondFactorEvidence } from '../lib/api';
import { errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { formatDate } from '../utils/date';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';

/** Der Proxy-Aufruf als fester Text; an Stelle des Schlüssels steht eine Umgebungsvariable. */
export function proxyExample(app: AppSettings, comments: [string, string]): string {
  return [
    `// ${comments[0]}`,
    `const antwort = await fetch('${app.inquiry.url}', {`,
    `  method: '${app.inquiry.method}',`,
    '  headers: {',
    "    'Content-Type': 'application/json',",
    `    // ${comments[1]}`,
    `    '${app.inquiry.keyHeader}': process.env.INQUIRY_KEY,`,
    '  },',
    "  body: JSON.stringify({ inquiryKind: 'demo', email: formular.email }),",
    '});',
  ].join('\n');
}

/** Reiter „Zugangswege": Endpunkt, Schlüsselstand, Rotieren und die Anleitung für die Webseite. */
export function AppAccessTab({
  app,
  totpPossible,
  onRotated,
}: {
  app: AppSettings;
  totpPossible: boolean;
  onRotated: (keyRotatedAt: string) => void;
}) {
  const t = useT();
  const toast = useToast();
  const evidenceState = useSecondFactorEvidence();
  const [rotating, setRotating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Der Klartext steht nur in der Antwort der Rotation und nur in diesem Dialog. */
  const [newKey, setNewKey] = useState<string | null>(null);
  const { inquiry } = app;

  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.show(done);
    } catch {
      toast.show(t('apps.copyFailed'));
    }
  }

  async function rotate(evidence?: SecondFactorEvidence) {
    setRotating(true);
    setError(null);
    try {
      const result = await rotateInquiryKey(app.slug, evidence);
      evidenceState.close();
      setNewKey(result.key);
      onRotated(result.rotatedAt);
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      evidenceState.close();
      setError(errorText(f, t('apps.rotateFailed')));
    } finally {
      setRotating(false);
    }
  }

  const rows: { label: string; value: ReactNode }[] = [
    { label: t('apps.endpointMethod'), value: inquiry.method },
    {
      label: t('apps.endpoint'),
      value: (
        <span className="flex items-center gap-2">
          <code className="min-w-0 break-all rounded bg-flaeche-3 px-1.5 py-0.5 text-sm">{inquiry.url}</code>
          <IconButton
            Icon={Copy}
            size="small"
            label={t('apps.copyEndpoint')}
            onClick={() => void copy(inquiry.url, t('apps.endpointCopied'))}
          />
        </span>
      ),
    },
    {
      label: t('apps.keyHeader'),
      value: <code className="rounded bg-flaeche-3 px-1.5 py-0.5 text-sm">{inquiry.keyHeader}</code>,
    },
    {
      label: t('apps.keyState'),
      value: (
        <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="flex items-center gap-1.5 font-medium">
            <KeyRound className="h-4 w-4 text-leise" aria-hidden="true" />
            {inquiry.keySet ? t('apps.keySet') : t('apps.keyNotSet')}
          </span>
          {inquiry.keySet && inquiry.keyRotatedAt && (
            <span className="text-sm text-leise">
              {t('apps.keyRotatedAt', { date: formatDate(inquiry.keyRotatedAt) })}
            </span>
          )}
          <Button variant="secondary" size="sm" onClick={() => void rotate()} loading={rotating}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {inquiry.keySet ? t('apps.rotate') : t('apps.createKey')}
          </Button>
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <Card className="p-5">
        <h2 className="text-base font-semibold text-text">{t('apps.accessTitle')}</h2>
        <p className="mt-1 text-sm text-leise">{t('apps.accessIntro', { name: app.name })}</p>
        <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
          {rows.map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-sm text-leise sm:pt-0.5">{row.label}</dt>
              <dd className="min-w-0 text-sm text-text">{row.value}</dd>
            </div>
          ))}
        </dl>
        {error && (
          <p role="alert" className="mt-3 text-sm text-gefahr">
            {error}
          </p>
        )}
      </Card>

      <Card className="p-5">
        <h2 className="text-base font-semibold text-text">{t('apps.guideTitle')}</h2>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-text">
          <li>{t('apps.guideStep1')}</li>
          <li>{t('apps.guideStep2')}</li>
          <li>{t('apps.guideStep3')}</li>
        </ol>
        <NoticeBar kind="attention" className="mt-4">
          {t('apps.guideWarning')}
        </NoticeBar>
        <h3 className="mb-2 mt-5 text-sm font-semibold text-text">{t('apps.exampleTitle')}</h3>
        <pre
          tabIndex={0}
          aria-label={t('apps.exampleTitle')}
          className="overflow-x-auto rounded-lg border border-rahmen bg-flaeche-2 p-3 text-sm text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primaer"
        >
          <code>{proxyExample(app, [t('apps.exampleComment1'), t('apps.exampleComment2')])}</code>
        </pre>
        <p className="mt-1 text-sm text-leise sm:hidden">{t('apps.exampleScrollHint')}</p>
      </Card>

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('apps.rotateTitle')}
        declaration={t('apps.rotateDeclaration')}
        totpPossible={totpPossible}
        loading={rotating}
        error={evidenceState.error}
        onCancel={evidenceState.close}
        onConfirm={(evidence) => void rotate(evidence)}
      />
      <Dialog
        open={newKey !== null}
        title={t('apps.newKeyTitle')}
        onClose={() => setNewKey(null)}
        footer={
          <Button variant="secondary" onClick={() => setNewKey(null)}>
            {t('apps.close')}
          </Button>
        }
      >
        <p className="mb-3 text-sm text-leise">{t('apps.newKeyText')}</p>
        <p className="mb-1 text-sm font-medium text-text">{t('apps.newKeyLabel')}</p>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-lg border border-rahmen bg-flaeche-2 px-3 py-2 text-sm">
            {newKey}
          </code>
          <IconButton
            Icon={Copy}
            label={t('apps.copyKey')}
            onClick={() => void copy(newKey ?? '', t('apps.keyCopied'))}
          />
        </div>
      </Dialog>
    </div>
  );
}
