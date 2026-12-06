import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge, Button, Dialog, Skeleton, useToast } from '@saas-instant/ui';
import { fetchAppMails, resetAppMail, saveAppMail, type AppMail, type SecondFactorEvidence } from '../lib/api';
import { errorText } from '../lib/api-client';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { useT } from '../i18n';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';

type Field = 'subject' | 'text';

/** Das Token, das ein Platzhalter im Text bildet. */
const token = (p: string) => `{{${p}}}`;

/** Einstellungen → Apps → Reiter „Mails“: eine Vorlage je Phase beziehungsweise Anlass. */
export function AppMailsTab({
  app,
  totpPossible,
}: {
  app: { slug: string; name: string };
  totpPossible: boolean;
}) {
  const t = useT();
  const toast = useToast();
  const evidenceState = useSecondFactorEvidence();
  const [mails, setMails] = useState<AppMail[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<AppMail | null>(null);
  const [subject, setSubject] = useState('');
  const [text, setText] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  /** Welche Handlung wartet gerade auf den Nachweis. */
  const [action, setAction] = useState<'save' | 'reset'>('save');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: Field; message: string } | null>(null);
  /** Cursor, der nach dem nächsten Rendern gesetzt wird (Einfügen per Chip). */
  const caret = useRef<{ field: Field; pos: number } | null>(null);
  const [focused, setFocused] = useState<Field>('text');
  const subjectRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(() => {
    setFailed(false);
    fetchAppMails(app.slug).then(setMails, () => setFailed(true));
  }, [app.slug]);
  useEffect(load, [load]);

  function open(mail: AppMail) {
    setEditing(mail);
    setSubject(mail.subject);
    setText(mail.text);
    setError(null);
    setConfirmReset(false);
    setFocused('text');
  }

  function close() {
    if (busy) return;
    evidenceState.close();
    setEditing(null);
    setConfirmReset(false);
  }

  /** Fügt den Platzhalter an der Cursorposition (oder statt der Auswahl) des zuletzt benutzten Feldes ein. */
  function insert(placeholder: string) {
    const field = focused;
    const el = field === 'subject' ? subjectRef.current : textRef.current;
    const value = el?.value ?? (field === 'subject' ? subject : text);
    const from = el?.selectionStart ?? value.length;
    const to = el?.selectionEnd ?? value.length;
    const next = value.slice(0, from) + token(placeholder) + value.slice(to);
    caret.current = { field, pos: from + token(placeholder).length };
    (field === 'subject' ? setSubject : setText)(next);
  }

  // Erst nach dem Rendern: ein gesetzter Wert würde den Cursor sonst ans Ende springen lassen.
  useLayoutEffect(() => {
    const c = caret.current;
    if (!c) return;
    caret.current = null;
    const el = c.field === 'subject' ? subjectRef.current : textRef.current;
    el?.focus();
    el?.setSelectionRange(c.pos, c.pos);
  });

  /** Das Nötigste vorab prüfen; die genaue Prüfung der Platzhalter bleibt beim Server. */
  function check(mail: AppMail): { field: Field; message: string } | null {
    if (subject.trim() === '') return { field: 'subject', message: t('apps.mailsNeedSubject') };
    if (text.trim() === '') return { field: 'text', message: t('apps.mailsNeedText') };
    const missing = mail.requiredPlaceholders.filter((p) => !text.includes(token(p)));
    if (missing.length > 0) {
      return { field: 'text', message: t('apps.mailsNeedPlaceholders', { names: missing.map(token).join(', ') }) };
    }
    return null;
  }

  async function run(kind: 'save' | 'reset', evidence?: SecondFactorEvidence) {
    if (!editing) return;
    if (kind === 'save') {
      const problem = check(editing);
      if (problem) {
        setError(problem);
        (problem.field === 'subject' ? subjectRef.current : textRef.current)?.focus();
        return;
      }
    }
    setAction(kind);
    setBusy(true);
    setError(null);
    try {
      const result =
        kind === 'save'
          ? await saveAppMail(app.slug, editing.kind, { subject, text }, evidence)
          : await resetAppMail(app.slug, editing.kind, evidence);
      evidenceState.close();
      setMails((list) => list?.map((m) => (m.kind === result.kind ? result : m)) ?? list);
      setEditing(null);
      setConfirmReset(false);
      toast.show(kind === 'save' ? t('apps.mailsSaved') : t('apps.mailsResetDone'));
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      evidenceState.close();
      // `app_mail_invalid` kommt mit Klartext vom Server.
      setError({ field: 'text', message: errorText(f, t('apps.mailsSaveFailed')) });
      setConfirmReset(false);
    } finally {
      setBusy(false);
    }
  }

  if (failed) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 pt-4 text-sm text-gefahr">
        <span>{t('apps.mailsLoadError')}</span>
        <Button variant="secondary" size="sm" onClick={load}>
          {t('apps.retry')}
        </Button>
      </div>
    );
  }
  if (mails === null) return <Skeleton className="mt-4 h-40 w-full" />;

  return (
    <div className="pt-4">
      <h2 className="mb-1 text-base font-semibold text-text">{t('apps.mailsTitle', { name: app.name })}</h2>
      <p className="mb-3 text-sm text-leise">{t('apps.mailsIntro')}</p>
      <div className="hidden overflow-x-auto rounded-lg border border-rahmen sm:block">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{t('apps.mailsList')}</caption>
          <thead className="bg-flaeche-2 text-leise">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">{t('apps.mailsColKind')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('apps.mailsColSubject')}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t('apps.mailsColState')}</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">{t('apps.mailsColAction')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-rahmen">
            {mails.map((m) => (
              <tr key={m.kind}>
                <td className="px-3 py-2 text-text">{m.label}</td>
                <td className="min-w-48 px-3 py-2 text-text">{m.subject}</td>
                <td className="px-3 py-2">
                  <Badge
                    className={m.customized ? 'bg-primaer-soft text-primaer-softtext' : 'bg-flaeche-3 text-leise'}
                  >
                    {m.customized ? t('apps.mailsCustom') : t('apps.mailsStandard')}
                  </Badge>
                </td>
                <td className="px-3 py-2 text-right">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="min-h-11 lg:min-h-8"
                    onClick={() => open(m)}
                    aria-label={t('apps.mailsEditKind', { name: m.label })}
                  >
                    {t('apps.edit')}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul
        aria-label={t('apps.mailsList')}
        className="divide-y divide-rahmen overflow-hidden rounded-lg border border-rahmen sm:hidden"
      >
        {mails.map((m) => (
          <li key={m.kind} className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-text">{m.label}</span>
              <Badge className={m.customized ? 'bg-primaer-soft text-primaer-softtext' : 'bg-flaeche-3 text-leise'}>
                {m.customized ? t('apps.mailsCustom') : t('apps.mailsStandard')}
              </Badge>
            </div>
            <p className="break-words text-sm text-text">{m.subject}</p>
            <Button
              variant="secondary"
              size="sm"
              className="min-h-11 self-start"
              onClick={() => open(m)}
              aria-label={t('apps.mailsEditKind', { name: m.label })}
            >
              {t('apps.edit')}
            </Button>
          </li>
        ))}
      </ul>

      <Dialog
        open={editing !== null && !confirmReset}
        title={editing ? t('apps.mailsDialogTitle', { name: editing.label }) : ''}
        size="lg"
        onClose={close}
        footer={
          <>
            {editing?.customized && (
              <Button variant="ghost" onClick={() => setConfirmReset(true)} disabled={busy} className="mr-auto">
                {t('apps.mailsReset')}
              </Button>
            )}
            <Button variant="ghost" onClick={close} disabled={busy}>
              {t('apps.cancel')}
            </Button>
            <Button form="app-mail" type="submit" loading={busy && action === 'save'}>
              {t('apps.save')}
            </Button>
          </>
        }
      >
        {editing && (
          <form
            id="app-mail"
            noValidate
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void run('save');
            }}
          >
            <div>
              <label htmlFor="app-mail-subject" className="mb-1 block text-sm font-medium text-text">
                {t('apps.mailsColSubject')}
              </label>
              <input
                id="app-mail-subject"
                ref={subjectRef}
                value={subject}
                onFocus={() => setFocused('subject')}
                onChange={(e) => setSubject(e.target.value)}
                aria-invalid={error?.field === 'subject' || undefined}
                aria-describedby={error?.field === 'subject' ? 'app-mail-error' : undefined}
                className="min-h-11 w-full rounded-md border border-rahmen bg-flaeche px-3 text-sm text-text lg:min-h-10"
              />
            </div>
            <div>
              <label htmlFor="app-mail-text" className="mb-1 block text-sm font-medium text-text">
                {t('apps.mailsText')}
              </label>
              <textarea
                id="app-mail-text"
                ref={textRef}
                rows={9}
                value={text}
                onFocus={() => setFocused('text')}
                onChange={(e) => setText(e.target.value)}
                aria-invalid={error?.field === 'text' || undefined}
                aria-describedby={error?.field === 'text' ? 'app-mail-error' : undefined}
                className="w-full rounded-md border border-rahmen bg-flaeche px-3 py-2 text-sm text-text"
              />
            </div>
            <div>
              <p className="mb-1 text-sm font-medium text-text">{t('apps.mailsPlaceholders')}</p>
              <p className="mb-2 text-sm text-leise">
                {focused === 'subject' ? t('apps.mailsPlaceholdersSubject') : t('apps.mailsPlaceholdersText')}
              </p>
              <ul className="flex flex-wrap gap-2">
                {(focused === 'subject' ? editing.subjectPlaceholders : editing.placeholders).map((p) => {
                  const required = editing.requiredPlaceholders.includes(p);
                  return (
                    <li key={p}>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="min-h-11 lg:min-h-8"
                        onClick={() => insert(p)}
                        aria-label={t(required ? 'apps.mailsInsertRequired' : 'apps.mailsInsert', { name: token(p) })}
                      >
                        {token(p)}
                        {required && <span aria-hidden="true"> *</span>}
                      </Button>
                    </li>
                  );
                })}
              </ul>
              {editing.requiredPlaceholders.length > 0 && (
                <p className="mt-2 text-sm text-leise">{t('apps.mailsRequiredNote')}</p>
              )}
            </div>
            <div>
              <p className="mb-1 text-sm font-medium text-text">{t('apps.mailsPreview')}</p>
              <pre
                aria-label={t('apps.mailsPreview')}
                className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-rahmen bg-flaeche-2 p-3 text-sm text-text"
              >
                {`${subject}\n\n${text}`}
              </pre>
            </div>
            {error && (
              <p id="app-mail-error" role="alert" className="text-sm text-gefahr">
                {error.message}
              </p>
            )}
          </form>
        )}
      </Dialog>

      <Dialog
        open={editing !== null && confirmReset}
        title={t('apps.mailsResetTitle')}
        onClose={() => setConfirmReset(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmReset(false)} disabled={busy}>
              {t('apps.cancel')}
            </Button>
            <Button variant="danger" loading={busy && action === 'reset'} onClick={() => void run('reset')}>
              {t('apps.mailsResetConfirm')}
            </Button>
          </>
        }
      >
        <p className="text-sm text-text">{t('apps.mailsResetText', { name: editing?.label ?? '' })}</p>
      </Dialog>

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('apps.mailsEvidenceTitle')}
        declaration={t('apps.mailsEvidenceDeclaration')}
        totpPossible={totpPossible}
        loading={busy}
        error={evidenceState.error}
        onCancel={evidenceState.close}
        onConfirm={(evidence) => void run(action, evidence)}
      />
    </div>
  );
}
