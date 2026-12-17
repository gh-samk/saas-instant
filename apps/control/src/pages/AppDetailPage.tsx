import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { Button, Skeleton, Tabs } from '@saas-instant/ui';
import { AppAccessTab } from '../components/AppAccessTab';
import { AppContractTab } from '../components/AppContractTab';
import { AppFlowTab } from '../components/AppFlowTab';
import { AppMailsTab } from '../components/AppMailsTab';
import { AppUpdatesTab } from '../components/AppUpdatesTab';
import { AppInvoiceTab } from '../components/AppInvoiceTab';
import { AppIcon } from '../components/AppIcon';
import { PricesCard } from '../components/PricesCard';
import { useAuth } from '../context/AuthContext';
import { fetchAppSettings, type AppSettings } from '../lib/api';
import { LINK_BUTTON } from '../lib/styles';
import { useT } from '../i18n';

/** Einstellungen → Apps → eine App: Reiter „Preise", „Ablauf", „Updates" und „Zugangswege". */
export function AppDetailPage() {
  const t = useT();
  const { slug = '' } = useParams();
  // `?tab=<key>` wählt den Startreiter; ein unbekannter oder für die Rolle verborgener Schlüssel fällt auf den ersten zurück.
  // shortcut: Reiterwechsel schreibt den Parameter nicht zurück.
  const startTab = useSearchParams()[0].get('tab') ?? undefined;
  const { state } = useAuth();
  const [app, setApp] = useState<AppSettings | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  // Rolle „Mitarbeit" (nur im Modus portal): Schreiben ist gesperrt, wie auf den Karten der Einstellungen.
  const staff = state?.accessRole === 'staff';
  const totpPossible = state?.totpSetUp ?? false;

  const load = useCallback(() => {
    setStatus('loading');
    fetchAppSettings().then(
      (apps) => {
        const found = apps.find((a) => a.slug === slug) ?? null;
        setApp(found);
        setStatus(found ? 'ready' : 'missing');
      },
      () => setStatus('failed'),
    );
  }, [slug]);
  useEffect(load, [load]);

  const back = (
    <Link to="/settings?tab=apps" className={`${LINK_BUTTON} mb-3`}>
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      {t('apps.backToAll')}
    </Link>
  );

  if (status !== 'ready' || app === null) {
    return (
      <section aria-label={t('apps.title')}>
        {back}
        {status === 'loading' && <Skeleton className="h-40 w-full" />}
        {status === 'missing' && <p role="alert" className="text-sm text-text">{t('apps.notFound')}</p>}
        {status === 'failed' && (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-gefahr">
            <span>{t('apps.loadError')}</span>
            <Button variant="secondary" size="sm" onClick={load}>
              {t('apps.retry')}
            </Button>
          </div>
        )}
      </section>
    );
  }

  return (
    <section aria-labelledby="app-title">
      {back}
      <div className="mb-5 flex items-center gap-3">
        <AppIcon name={app.name} iconUrl={app.iconUrl} size="lg" />
        <div>
          <h1 id="app-title" className="text-2xl font-semibold tracking-tight text-text">
            {app.name}
          </h1>
          <p className="text-sm text-leise">{app.slug}</p>
          {app.contract.version === 2 && app.contract.passed !== true && (
            <p role="status" className="mt-1 text-sm font-medium text-gefahr">{t('apps.contractUnchecked')}</p>
          )}
        </div>
      </div>
      {staff && <p role="note" className="mb-4 text-sm text-leise">{t('sso.staffReadOnly')}</p>}
      <fieldset disabled={staff} className="m-0 min-w-0 border-0 p-0">
        <Tabs
          startKey={startTab}
          entries={[
            {
              key: 'prices',
              title: t('apps.tabPrices'),
              content: <PricesCard totpPossible={totpPossible} app={{ slug: app.slug, name: app.name }} />,
            },
            {
              key: 'flow',
              title: t('apps.tabFlow'),
              content: <AppFlowTab app={app} totpPossible={totpPossible} onSaved={setApp} />,
            },
            {
              key: 'invoices',
              title: t('apps.tabInvoices'),
              content: <AppInvoiceTab app={app} totpPossible={totpPossible} onSaved={setApp} />,
            },
            {
              key: 'updates',
              title: t('apps.tabUpdates'),
              content: <AppUpdatesTab app={app} totpPossible={totpPossible} onSaved={setApp} />,
            },
            {
              key: 'access',
              title: t('apps.tabAccess'),
              content: (
                <AppAccessTab
                  app={app}
                  totpPossible={totpPossible}
                  onRotated={(keyRotatedAt) =>
                    setApp({ ...app, inquiry: { ...app.inquiry, keySet: true, keyRotatedAt } })
                  }
                />
              ),
            },
            ...(app.contract.version === 2 && !staff
              ? [
                  {
                    key: 'contract',
                    title: t('apps.tabContract'),
                    content: <AppContractTab app={app} totpPossible={totpPossible} onSaved={setApp} />,
                  },
                ]
              : []),
            ...(!staff
              ? [
                  {
                    key: 'mails',
                    title: t('apps.tabMails'),
                    content: <AppMailsTab app={{ slug: app.slug, name: app.name }} totpPossible={totpPossible} />,
                  },
                ]
              : []),
          ]}
        />
      </fieldset>
    </section>
  );
}
