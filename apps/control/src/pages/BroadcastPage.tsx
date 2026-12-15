import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, NoticeBar, Select, Skeleton, useToast } from '@saas-instant/ui';
import { BroadcastTabs } from '../components/BroadcastTabs';
import { BroadcastSendDialog } from '../components/BroadcastSendDialog';
import { useAuth } from '../context/AuthContext';
import { useT } from '../i18n';
import { errorText } from '../lib/api-client';
import {
  NOTICE_SUBJECT_MAX_LENGTH,
  NOTICE_TEXT_MAX_LENGTH,
  fetchAppSettings,
  previewNotice,
  type AppSettings,
  type NoticePreview,
} from '../lib/api';
import { LINK_BUTTON } from '../lib/styles';

/**
 * ===========================================================================
 * MITTEILUNGEN JE APP
 * ===========================================================================
 *
 * Die Betreiberin wählt eine App und schreibt Betreff und Text. Wer die Mail bekommt, steht NICHT hier: Der Server nimmt
 * die bestätigten Kontaktadressen der Organisationen mit laufendem oder pausiertem Abo dieser App, und die Seite zeigt vor
 * dem Versand nur die Zahl und die Mail, so wie sie hinausgeht (serverseitig gebaut, hier nur angezeigt).
 *
 * VORSCHAU VOR VERSAND, AN DEN STAND GEBUNDEN. Versenden lässt sich nur, was zuletzt angesehen wurde: Ändert sich App,
 * Betreff oder Text, gilt die Vorschau als überholt und der Knopf ist gesperrt, bis sie neu aufgebaut ist.
 *
 * VORSCHAU OHNE ZWEITEN FAKTOR, VERSAND NUR MIT. Der Server hält es genauso (`BroadcastController` nur am `SessionGuard`,
 * `BroadcastSendController` zusätzlich am `SecondFactorGuard`). Wer einen Text ansieht, erreicht damit niemanden.
 */
export function BroadcastPage() {
  const t = useT();
  const toast = useToast();
  const { state } = useAuth();
  const totpPossible = state?.totpSetUp ?? false;

  const [apps, setApps] = useState<AppSettings[] | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appSlug, setAppSlug] = useState('');
  const [subject, setSubject] = useState('');
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Die Vorschau samt dem Stand, zu dem sie gehört. */
  const [preview, setPreview] = useState<{ input: string; data: NoticePreview } | null>(null);
  const [textOnly, setTextOnly] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [enqueued, setEnqueued] = useState<number | null>(null);
  const [already, setAlready] = useState(false);

  const [reload, setReload] = useState(0);
  useEffect(() => {
    setAppsError(null);
    fetchAppSettings().then(setApps, (e) => setAppsError(errorText(e, t('mitteilungen.appsLoadFailed'))));
  }, [reload, t]);

  const input = { appSlug, subject: subject.trim(), text: text.trim() };
  const key = JSON.stringify(input);
  const ready = input.appSlug !== '' && input.subject !== '' && input.text !== '';
  const current = preview !== null && preview.input === key ? preview.data : null;
  const stale = preview !== null && current === null;
  const appName = apps?.find((a) => a.slug === appSlug)?.name ?? appSlug;

  async function buildPreview() {
    setLoading(true);
    setError(null);
    setEnqueued(null);
    try {
      setPreview({ input: key, data: await previewNotice(input) });
    } catch (e) {
      setError(errorText(e, t('mitteilungen.previewFailed')));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section aria-labelledby="broadcast-title">
      <h1 id="broadcast-title" className="mb-1 text-2xl font-semibold tracking-tight text-text">
        {t('mitteilungen.title')}
      </h1>
      <BroadcastTabs />
      <p className="mb-4 max-w-3xl text-sm text-leise">{t('mitteilungen.intro')}</p>

      {appsError !== null ? (
        <div role="alert" className="mb-4">
          <p className="text-sm text-gefahr">{appsError}</p>
          <Button variant="secondary" className="mt-2" onClick={() => setReload((n) => n + 1)}>
            {t('mitteilungen.retry')}
          </Button>
        </div>
      ) : apps === null ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <Card className="mb-4 max-w-3xl p-[18px]">
          <form
            noValidate
            onSubmit={(ev) => {
              ev.preventDefault();
              if (ready && !loading) void buildPreview();
            }}
            className="space-y-4"
          >
            <div>
              <label htmlFor="notice-app" className="mb-1 block text-sm font-medium text-text">
                {t('mitteilungen.appLabel')}
              </label>
              <Select id="notice-app" value={appSlug} onChange={(e) => setAppSlug(e.target.value)}>
                <option value="">{t('mitteilungen.appChoose')}</option>
                {apps.map((a) => (
                  <option key={a.id} value={a.slug}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label htmlFor="notice-subject" className="mb-1 block text-sm font-medium text-text">
                {t('mitteilungen.subjectLabel')}
              </label>
              <input
                id="notice-subject"
                type="text"
                value={subject}
                maxLength={NOTICE_SUBJECT_MAX_LENGTH}
                onChange={(e) => setSubject(e.target.value.replace(/[\r\n]+/g, ' '))}
                aria-describedby="notice-subject-hint"
                className="min-h-11 w-full rounded-md border border-rahmen bg-flaeche px-3 text-sm text-text lg:min-h-10"
              />
              <p id="notice-subject-hint" className="mt-1 text-xs text-leise">
                {t('mitteilungen.subjectHint', { max: NOTICE_SUBJECT_MAX_LENGTH })}
              </p>
            </div>
            <div>
              <label htmlFor="notice-text" className="mb-1 block text-sm font-medium text-text">
                {t('mitteilungen.textLabel')}
              </label>
              <textarea
                id="notice-text"
                rows={10}
                value={text}
                maxLength={NOTICE_TEXT_MAX_LENGTH}
                onChange={(e) => setText(e.target.value)}
                aria-describedby="notice-text-hint"
                className="w-full rounded-md border border-rahmen bg-flaeche px-3 py-2 text-sm text-text"
              />
              <p id="notice-text-hint" className="mt-1 text-xs text-leise">
                {t('mitteilungen.textHint', { max: NOTICE_TEXT_MAX_LENGTH })}
              </p>
            </div>
            <Button type="submit" variant="secondary" loading={loading} disabled={!ready}>
              {t('mitteilungen.previewButton')}
            </Button>
            {error !== null && (
              <p role="alert" className="text-sm text-gefahr">
                {error}
              </p>
            )}
          </form>
        </Card>
      )}

      {stale && (
        <div className="mb-4 max-w-3xl">
          <NoticeBar kind="notice">{t('mitteilungen.previewStale')}</NoticeBar>
        </div>
      )}

      {current !== null && (
        <Card className="mb-4 max-w-3xl p-[18px]" aria-label={t('mitteilungen.previewFrame')}>
          <p className="text-sm font-semibold text-text" role="status">
            {current.count === 0
              ? t('mitteilungen.recipientsNone')
              : t(current.count === 1 ? 'mitteilungen.recipientsOne' : 'mitteilungen.recipientsMany', { count: current.count })}
          </p>
          <p className="mt-1 text-sm text-leise">{t('mitteilungen.recipientsNote')}</p>

          <div className="mt-4 overflow-hidden rounded-xl border border-rahmen">
            <div className="border-b border-rahmen bg-flaeche-3 px-4 py-3">
              <p className="text-xs uppercase tracking-wide text-leise">{t('mitteilungen.previewSubject')}</p>
              <p className="mt-0.5 break-words text-sm font-semibold text-text">{current.subject}</p>
            </div>
            <iframe title={t('mitteilungen.previewFrame')} srcDoc={current.html} sandbox="" className="block h-[520px] w-full border-0 bg-flaeche-2" />
          </div>

          <button
            type="button"
            onClick={() => setTextOnly(!textOnly)}
            className={`mt-3 text-sm ${LINK_BUTTON}`}
            aria-expanded={textOnly}
          >
            {textOnly ? t('mitteilungen.textOnlyHide') : t('mitteilungen.textOnlyShow')}
          </button>
          {textOnly && (
            <div className="mt-2 rounded-lg border border-rahmen bg-flaeche px-4 py-3">
              <p className="mb-2 text-sm text-leise">{t('mitteilungen.textOnlyNote')}</p>
              <pre className="whitespace-pre-wrap break-words font-mono text-sm text-text">{current.text}</pre>
            </div>
          )}

          <div className="mt-4">
            <Button variant="danger" disabled={current.count === 0} onClick={() => setSendOpen(true)}>
              {t('mitteilungen.sendButton')}
            </Button>
          </div>
        </Card>
      )}

      {enqueued !== null && (
        <div className="max-w-3xl" role="status">
          <NoticeBar kind="confirmed">
            {already && <>{t('mitteilungen.alreadyEnqueued')} </>}
            {t(enqueued === 1 ? 'mitteilungen.enqueuedOne' : 'mitteilungen.enqueuedMany', { count: enqueued })}{' '}
            {t('mitteilungen.enqueuedNote')}{' '}
            <Link to="/broadcast/mail-log" className={LINK_BUTTON}>
              {t('mitteilungen.openLog')}
            </Link>
          </NoticeBar>
        </div>
      )}

      {current !== null && (
        <BroadcastSendDialog
          open={sendOpen}
          input={input}
          appName={appName}
          recipientCount={current.count}
          previewToken={current.previewToken}
          totpPossible={totpPossible}
          onClose={() => setSendOpen(false)}
          onEnqueued={(count, wasAlready) => {
            setSendOpen(false);
            setEnqueued(count);
            setAlready(wasAlready);
            setPreview(null);
            setSubject('');
            setText('');
            toast.show(t('mitteilungen.enqueuedToast'));
          }}
        />
      )}
    </section>
  );
}
