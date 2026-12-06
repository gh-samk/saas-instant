import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Dialog, NoticeBar, Select } from '@saas-instant/ui';
import {
  createSubscription,
  fetchPrices,
  updateSubscription,
  type AppSettings,
  type CompanyStatus,
  type PaymentInterval,
  type PriceListTier,
  type Subscription,
} from '../lib/api';
import { errorText } from '../lib/api-client';
import { PAYMENT_INTERVAL_LABEL } from '../lib/company-status';
import { useT } from '../i18n';

type StartPhase = Extract<CompanyStatus, 'trial' | 'demo' | 'paying' | 'exempt'>;
const START_PHASES: readonly StartPhase[] = ['trial', 'demo', 'paying', 'exempt'];
const INTERVALS: readonly PaymentInterval[] = ['yearly', 'half_yearly', 'monthly'];

/**
 * Abo hinzufügen. Der Server legt ein neues Abo nur als Anfrage oder Demo an;
 * Testphase, zahlend und befreit sind danach ein Phasenwechsel — beides läuft
 * hier hintereinander, damit die Person nur EINE Handlung sieht.
 */
export function SubscriptionAddDialog({
  companyId,
  apps,
  onClose,
  onDone,
}: {
  companyId: string;
  /** Apps, die die Organisation noch nicht nutzt. */
  apps: AppSettings[];
  onClose: () => void;
  onDone: (created: Subscription) => void;
}) {
  const t = useT();
  const [slug, setSlug] = useState(apps[0]?.slug ?? '');
  const [phase, setPhase] = useState<StartPhase>('trial');
  const [tier, setTier] = useState('');
  const [payInterval, setPayInterval] = useState<PaymentInterval | ''>('');
  const [tried, setTried] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Stufen der gewählten App; `null`, solange sie laden oder der Abruf scheiterte. */
  const [tiers, setTiers] = useState<PriceListTier[] | null>(null);
  const [tiersFailed, setTiersFailed] = useState(false);
  const navigate = useNavigate();

  // Jede App hat eigene Stufen: bei Wechsel neu laden und die Auswahl verwerfen.
  useEffect(() => {
    if (slug === '') return;
    let active = true;
    setTiers(null);
    setTiersFailed(false);
    setTier('');
    fetchPrices(slug).then(
      (list) => active && setTiers(list.tiers.filter((x) => !x.archived)),
      () => active && setTiersFailed(true),
    );
    return () => {
      active = false;
    };
  }, [slug]);

  const app = apps.find((a) => a.slug === slug);
  const paying = phase === 'paying';
  const noTiers = tiers?.length === 0;
  const tierMissing = paying && (tier === '' || payInterval === '');

  function close() {
    if (!loading) onClose();
  }

  async function submit() {
    setTried(true);
    if (!app || tierMissing) return;
    setLoading(true);
    setError(null);
    try {
      const created = await createSubscription(companyId, {
        appSlug: app.slug,
        phase: phase === 'demo' ? 'demo' : 'inquiry',
      });
      onDone(
        phase === 'demo'
          ? created
          : await updateSubscription(created.id, {
              phase,
              ...(paying && payInterval !== '' ? { priceTier: tier, paymentInterval: payInterval } : {}),
            }),
      );
    } catch (f) {
      setError(errorText(f, t('apps.addFailed')));
    } finally {
      setLoading(false);
    }
  }

  const phaseText: Record<StartPhase, { title: string; text: string }> = {
    trial: {
      title: t('common.companyStatus.label2'),
      text: t('apps.addTrialText', { days: app?.trialDays ?? '–' }),
    },
    demo: {
      title: t('common.companyStatus.demo'),
      text: app && !app.demoEnabled ? t('apps.addDemoOff', { name: app.name }) : t('apps.addDemoText'),
    },
    paying: { title: t('common.companyStatus.label3'), text: t('apps.addPayingText') },
    exempt: { title: t('common.companyStatus.label4'), text: t('apps.addExemptText') },
  };
  const hint: Record<StartPhase, string> = {
    trial: t('apps.addHintTrial'),
    demo: t('apps.addHintDemo'),
    paying: t('apps.addHintPaying'),
    exempt: t('apps.addHintExempt'),
  };

  return (
    <Dialog
      open
      title={t('apps.addTitle')}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={loading}>
            {t('apps.cancel')}
          </Button>
          <Button form="subscription-add" type="submit" loading={loading} disabled={apps.length === 0 || (paying && noTiers)}>
            {t('apps.addSubmit')}
          </Button>
        </>
      }
    >
      {apps.length === 0 ? (
        <p className="text-sm text-text">{t('apps.addNoApp')}</p>
      ) : (
        <form
          id="subscription-add"
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div>
            <label htmlFor="subscription-app" className="mb-1 block text-sm font-medium text-text">
              {t('apps.addApp')}
            </label>
            <Select id="subscription-app" value={slug} onChange={(e) => setSlug(e.target.value)}>
              {apps.map((a) => (
                <option key={a.slug} value={a.slug}>
                  {a.name}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-sm text-leise">{t('apps.addAppHint')}</p>
          </div>

          <fieldset>
            <legend className="mb-1 text-sm font-medium text-text">{t('apps.addStartPhase')}</legend>
            <div className="flex flex-col gap-2">
              {START_PHASES.map((p) => {
                const off = p === 'demo' && app?.demoEnabled === false;
                return (
                  <label
                    key={p}
                    className={`flex min-h-11 items-start gap-3 rounded-lg border border-rahmen px-3 py-2 lg:min-h-0 ${
                      off ? 'opacity-60' : 'cursor-pointer hover:bg-primaer-softer'
                    }`}
                  >
                    <input
                      type="radio"
                      name="subscription-phase"
                      className="mt-1"
                      checked={phase === p}
                      disabled={off}
                      onChange={() => setPhase(p)}
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-text">{phaseText[p].title}</span>
                      <span className="block text-sm text-leise">{phaseText[p].text}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <fieldset disabled={!paying} className="m-0 min-w-0 border-0 p-0 disabled:opacity-60">
            <legend className="mb-1 text-sm font-medium text-text">{t('apps.addPayingOnly')}</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="subscription-tier" className="mb-1 block text-sm font-medium text-text">
                  {t('apps.addTier')}
                </label>
                <Select
                  id="subscription-tier"
                  value={tier}
                  disabled={noTiers}
                  aria-describedby={noTiers ? 'subscription-no-tiers' : undefined}
                  onChange={(e) => setTier(e.target.value)}
                >
                  <option value="">{t('apps.addTierPick')}</option>
                  {(tiers ?? []).map((x) => (
                    <option key={x.key} value={x.key}>
                      {x.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <label htmlFor="subscription-interval" className="mb-1 block text-sm font-medium text-text">
                  {t('apps.addInterval')}
                </label>
                <Select
                  id="subscription-interval"
                  value={payInterval}
                  onChange={(e) => setPayInterval(e.target.value as PaymentInterval | '')}
                >
                  <option value="">{t('apps.addIntervalPick')}</option>
                  {INTERVALS.map((i) => (
                    <option key={i} value={i}>
                      {PAYMENT_INTERVAL_LABEL[i]}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            {paying && tiersFailed && (
              <p role="alert" className="mt-2 text-sm text-gefahr">
                {t('apps.addTiersFailed')}
              </p>
            )}
            {tried && tierMissing && (
              <p role="alert" className="mt-2 text-sm text-gefahr">
                {t('apps.addNeedTier')}
              </p>
            )}
          </fieldset>

          {tiers?.length === 0 && app && (
              <div id="subscription-no-tiers" role="status" className=" flex flex-wrap items-center gap-3 text-sm text-text">
                <span>{t('apps.addNoTiers')}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  className="min-h-11 lg:min-h-8"
                  onClick={() => navigate(`/settings/apps/${encodeURIComponent(app.slug)}`)}
                >
                  {t('apps.addNoTiersButton')}
                </Button>
              </div>
            )}
          <NoticeBar kind="notice">{hint[phase]}</NoticeBar>
          {error && (
            <p role="alert" className="text-sm text-gefahr">
              {error}
            </p>
          )}
        </form>
      )}
    </Dialog>
  );
}
