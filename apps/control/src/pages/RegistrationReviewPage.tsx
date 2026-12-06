import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Check, ClipboardCheck, X } from 'lucide-react';
import { Button, Card, Dialog, EmptyState, NoticeBar, Skeleton } from '@saas-instant/ui';
import { AppIcon } from '../components/AppIcon';
import { Field } from '../components/DetailBlock';
import { TextArea } from '../components/FormFields';
import { PriceTierField, useActiveTiers } from '../components/PriceTierField';
import { SecondFactorEvidenceDialog } from '../components/SecondFactorEvidenceDialog';
import { useAuth } from '../context/AuthContext';
import { useT } from '../i18n';
import { errorText } from '../lib/api-client';
import {
  decideRegistration,
  fetchAppSettings,
  fetchCompany,
  fetchRegistration,
  fetchSubscriptions,
  type Company,
  type RegistrationDetail,
  type SecondFactorEvidence,
  type Subscription,
} from '../lib/api';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { formatDate } from '../utils/date';

type Decision = 'approve' | 'reject';

/** Obergrenze der Begründung beim Ablehnen (wie im Backend). */
const REASON_MAX = 500;

/**
 * Registrierung prüfen: die Angaben aus der Registrierung und die zwei
 * Entscheidungen. „Heute" zeigt nur den Eintrag; entschieden wird hier, mit
 * dem bestehenden Ablauf (zweiter Faktor erst auf Verlangen des Servers).
 *
 * Die Adresse trägt die Abo-Kennung aus der Aufgabe. Wartet das Abo nicht
 * (mehr) auf Freigabe, sagt die Seite das, statt eine Entscheidung anzubieten.
 */
export function RegistrationReviewPage() {
  const t = useT();
  const navigate = useNavigate();
  const { subscriptionId = '' } = useParams();
  const { state } = useAuth();
  const totpPossible = state?.totpSetUp ?? false;
  // Rolle Mitarbeit (Modus portal): Entscheiden ist Admins vorbehalten, der Server antwortet 403.
  const staff = state?.accessRole === 'staff';
  const evidenceState = useSecondFactorEvidence();

  const [company, setCompany] = useState<Company | null>(null);
  const [sub, setSub] = useState<Subscription | null | undefined>(undefined);
  const [detail, setDetail] = useState<RegistrationDetail | null>(null);
  const [iconUrl, setIconUrl] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [decision, setDecision] = useState<{ sub: Subscription; kind: Decision } | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [tier, setTier] = useState('');
  const [tierTried, setTierTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const { tiers, failed: tiersFailed } = useActiveTiers(detail?.appSlug ?? '', sub != null);
  // Eine schon gesetzte Stufe ist vorgewählt, solange sie noch aktiv ist.
  useEffect(() => {
    if (sub && tiers?.some((x) => x.key === sub.priceTier)) setTier(sub.priceTier ?? '');
  }, [sub, tiers]);
  const noTiers = tiers !== null && tiers.length === 0;

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const d = await fetchRegistration(subscriptionId);
      const [c, subs, apps] = await Promise.all([
        fetchCompany(d.companyId),
        fetchSubscriptions(d.companyId),
        // Das Icon ist Beiwerk: scheitert der Abruf, bleibt der Buchstabe.
        fetchAppSettings().catch(() => []),
      ]);
      setDetail(d);
      setCompany(c);
      setIconUrl(apps.find((a) => a.slug === d.appSlug)?.iconUrl ?? null);
      const found = subs.find((s) => s.id === subscriptionId);
      setSub(found?.awaitingApproval ? found : null);
    } catch (f) {
      setLoadError(errorText(f, t('registrierung.loadError')));
    }
  }, [subscriptionId, t]);

  useEffect(() => {
    if (!staff) void load();
  }, [load, staff]);

  async function run(d: { sub: Subscription; kind: Decision }, evidence?: SecondFactorEvidence) {
    setBusy(true);
    setError(null);
    try {
      await decideRegistration(d.sub.id, d.kind, evidence, reason, d.kind === 'approve' ? tier : undefined);
      evidenceState.close();
      setRejectOpen(false);
      setResult(
        t(d.kind === 'approve' ? 'registrierung.approved' : 'registrierung.rejected', {
          app: d.sub.appName,
        }),
      );
      setDecision(null);
      await load();
    } catch (f) {
      if (evidenceState.handle(f, evidence)) return;
      // Ein Fehler ohne Bezug zum zweiten Faktor: der Dialog schließt, sonst läge die Meldung dahinter.
      evidenceState.close();
      setError(errorText(f, t('registrierung.decisionFailed')));
    } finally {
      setBusy(false);
    }
  }

  function decide(sub: Subscription, kind: Decision) {
    setResult(null);
    setError(null);
    if (kind === 'approve' && (tier === '' || noTiers)) {
      setTierTried(true);
      return;
    }
    setDecision({ sub, kind });
    setReason('');
    if (kind === 'reject') setRejectOpen(true);
    else void run({ sub, kind });
  }

  const back = (
    <Button variant="secondary" onClick={() => navigate('/')}>
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      {t('registrierung.back')}
    </Button>
  );

  const interval: Record<string, string> = {
    yearly: t('registrierung.intervalYearly'),
    half_yearly: t('registrierung.intervalHalfYearly'),
    monthly: t('registrierung.intervalMonthly'),
  };

  return (
    <section aria-labelledby="registration-title" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <h1 id="registration-title" className="min-w-0 text-2xl font-semibold tracking-tight text-text">
          {t('registrierung.title')}
        </h1>
        {back}
      </div>

      {result !== null && (
        <div role="status">
          <NoticeBar kind="confirmed">{result}</NoticeBar>
        </div>
      )}

      {staff ? (
        <Card className="p-6">
          <p role="alert" className="text-sm text-text">
            {t('registrierung.adminOnly')}
          </p>
        </Card>
      ) : loadError !== null ? (
        <Card className="p-6">
          <p role="alert" className="mb-3 text-sm text-text">
            {loadError}
          </p>
          <Button variant="secondary" onClick={() => void load()}>
            {t('registrierung.retry')}
          </Button>
        </Card>
      ) : sub === undefined || company === null || detail === null ? (
        <div aria-busy="true" className="space-y-2">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      ) : sub === null ? (
        <Card>
          <EmptyState
            Icon={ClipboardCheck}
            title={t('registrierung.noneTitle')}
            notice={t('registrierung.noneHint')}
          />
        </Card>
      ) : (
        <Card className="p-6">
            <div className="mb-3 flex items-center gap-3">
              <AppIcon name={sub.appName} iconUrl={iconUrl} />
              <h2 className="min-w-0 break-words text-lg font-semibold text-text">
                {t('registrierung.sectionTitle', { app: sub.appName })}
              </h2>
            </div>
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={t('registrierung.fieldCompany')}>{company.name}</Field>
              <Field label={t('registrierung.fieldContact')}>{company.contactName ?? ''}</Field>
              <Field label={t('registrierung.fieldEmail')}>{company.contactEmail ?? ''}</Field>
              <Field label={t('registrierung.fieldPhone')}>{company.contactPhone ?? ''}</Field>
              <Field label={t('registrierung.fieldAddress')}>
                {[
                  [company.street, company.houseNumber].filter(Boolean).join(' '),
                  [company.postalCode, company.city].filter(Boolean).join(' '),
                ]
                  .filter((line) => line !== '')
                  .join(', ')}
              </Field>
              <Field label={t('registrierung.fieldVatId')}>{company.vatId ?? ''}</Field>
              <Field label={t('registrierung.fieldApp')}>{sub.appName}</Field>
              <Field label={t('registrierung.fieldTier')}>{sub.priceTier ?? ''}</Field>
              <Field label={t('registrierung.fieldInterval')}>
                {sub.paymentInterval === null ? '' : (interval[sub.paymentInterval] ?? sub.paymentInterval)}
              </Field>
              <Field label={t('registrierung.fieldRegistered')}>
                <span className="ziffern-tabellarisch">{formatDate(sub.createdAt)}</span>
              </Field>
            </dl>
            <h3 className="mb-1 mt-5 text-sm font-semibold text-text">{t('registrierung.messageTitle')}</h3>
            {/* Nur als Text-Knoten: die Nachricht stammt aus dem öffentlichen Formular. */}
            <p className="whitespace-pre-wrap break-words text-sm text-text">
              {detail.message ?? t('registrierung.messageNone')}
            </p>
            <h3 className="mb-1 mt-5 text-sm font-semibold text-text">{t('registrierung.consentTitle')}</h3>
            {detail.terms === null && detail.paidTerms === null && (
              <p className="text-sm text-leise">{t('registrierung.consentNone')}</p>
            )}
            {detail.terms !== null && (
              <div className="text-sm text-text">
                <p>
                  {t('registrierung.termsLine', {
                    version: detail.terms.version,
                    date: formatDate(detail.terms.acceptedAt),
                  })}
                </p>
                <details className="mt-1">
                  <summary className="cursor-pointer text-leise">{t('registrierung.wordingToggle')}</summary>
                  <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rahmen bg-flaeche-2 p-3 font-sans">
                    {detail.terms.wording}
                  </pre>
                </details>
              </div>
            )}
            {detail.paidTerms !== null && (
              <p className="mt-2 text-sm text-text">
                {t('registrierung.paidTermsLine', {
                  terms: detail.paidTerms.accepted.join(', '),
                  date: formatDate(detail.paidTerms.acceptedAt),
                })}
              </p>
            )}
            <div className="mt-4">
              <PriceTierField
                id="approve-tier"
                appSlug={detail.appSlug}
                tiers={tiers}
                failed={tiersFailed}
                value={tier}
                onChange={setTier}
                invalid={tierTried}
                archived={sub.priceTier !== null && tiers !== null && !tiers.some((x) => x.key === sub.priceTier)}
              />
            </div>
            <p className="mt-4 text-sm text-leise">{t('registrierung.decisionHint')}</p>
            {error !== null && !rejectOpen && (
              <p role="alert" className="mt-3 text-sm text-gefahr">
                {error}
              </p>
            )}
            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:justify-end">
              <Button variant="secondary" disabled={busy} onClick={() => decide(sub, 'reject')}>
                <X className="h-4 w-4" aria-hidden="true" />
                {t('registrierung.reject')}
              </Button>
              <Button loading={busy} disabled={busy || noTiers || tiersFailed || tiers === null} onClick={() => decide(sub, 'approve')}>
                <Check className="h-4 w-4" aria-hidden="true" />
                {t('registrierung.approve')}
              </Button>
            </div>
        </Card>
      )}

      <Dialog
        open={rejectOpen}
        title={t('registrierung.rejectTitle')}
        size="sm"
        onClose={() => !busy && setRejectOpen(false)}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setRejectOpen(false)}>
              {t('registrierung.rejectCancel')}
            </Button>
            <Button variant="danger" loading={busy} onClick={() => decision !== null && void run(decision)}>
              {t('registrierung.rejectConfirm')}
            </Button>
          </>
        }
      >
        <p className="text-sm text-text">
          {t('registrierung.rejectBody', {
            company: company?.name ?? '',
            app: decision?.sub.appName ?? '',
          })}
        </p>
        <div className="mt-3">
          <TextArea
            id="reject-reason"
            label={t('registrierung.reasonLabel')}
            value={reason}
            onChange={(v) => setReason(v.slice(0, REASON_MAX))}
            helperText={`${t('registrierung.reasonHint')} ${t('registrierung.reasonCount', { count: reason.length, max: REASON_MAX })}`}
          />
        </div>
        {error !== null && (
          <p role="alert" className="mt-3 text-sm text-gefahr">
            {error}
          </p>
        )}
      </Dialog>

      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t(
          decision?.kind === 'reject'
            ? 'registrierung.evidenceRejectTitle'
            : 'registrierung.evidenceApproveTitle',
        )}
        declaration={t('registrierung.evidenceDeclaration')}
        totpPossible={totpPossible}
        loading={busy}
        error={evidenceState.error}
        onCancel={evidenceState.close}
        onConfirm={(evidence) => decision !== null && void run(decision, evidence)}
      />
    </section>
  );
}
