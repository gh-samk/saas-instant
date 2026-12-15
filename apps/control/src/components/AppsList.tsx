import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { LayoutGrid } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Skeleton } from '@saas-instant/ui';
import { fetchAppSettings, type AppSettings } from '../lib/api';
import { COMPANY_STATUS, STATUS_ORDER } from '../lib/company-status';
import { LINK_BUTTON } from '../lib/styles';
import { useT } from '../i18n';
import { AppIcon } from './AppIcon';

/** Einstellungen → Apps: alle aktiven Apps mit Icon und dem Knopf zur Detailseite. */
export function AppsList() {
  const t = useT();
  const [apps, setApps] = useState<AppSettings[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    fetchAppSettings().then(setApps, () => setFailed(true));
  }, []);
  useEffect(load, [load]);

  if (failed) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-gefahr">
        <span>{t('apps.loadError')}</span>
        <Button variant="secondary" size="sm" onClick={load}>
          {t('apps.retry')}
        </Button>
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-lg font-semibold text-text">{t('apps.title')}</h2>
      <p className="mb-4 mt-1 max-w-2xl text-sm text-leise">{t('apps.intro')}</p>
      {apps === null ? (
        <Skeleton className="h-40 w-full" />
      ) : apps.length === 0 ? (
        <Card>
          <EmptyState title={t('apps.emptyTitle')} notice={t('apps.emptyNotice')} Icon={LayoutGrid} />
        </Card>
      ) : (
        <Card>
          <ul aria-label={t('apps.listLabel')} className="divide-y divide-rahmen">
            {apps.map((app) => (
              <li key={app.slug} className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4">
                <AppIcon name={app.name} iconUrl={app.iconUrl} />
                <div className="min-w-0 flex-1 basis-40">
                  <p className="break-words font-semibold text-text">{app.name}</p>
                  <p className="text-sm text-leise">{app.slug}</p>
                </div>
                <div className="text-sm sm:w-40">
                  <p className="ziffern-tabellarisch font-medium text-text">
                    {t('apps.subsCount', { count: app.subscriptionCount })}
                  </p>
                  <ul className="flex flex-wrap gap-x-3 text-leise">
                    {STATUS_ORDER.filter((p) => (app.subscriptionsByPhase[p] ?? 0) > 0).map((p) => (
                      <li key={p}>{`${app.subscriptionsByPhase[p]} ${COMPANY_STATUS[p].label}`}</li>
                    ))}
                  </ul>
                </div>
                <p className="ziffern-tabellarisch text-sm font-medium text-text sm:w-32">
                  {app.priceTierCount === undefined
                    ? t('apps.tierCountUnknown')
                    : t('apps.tierCount', { count: app.priceTierCount })}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-sm text-leise">
                  <Badge
                    className={
                      app.demoEnabled
                        ? 'bg-primaer-soft text-primaer-softtext'
                        : 'bg-flaeche-3 text-leise'
                    }
                  >
                    {app.demoEnabled ? t('apps.demoOn') : t('apps.demoOff')}
                  </Badge>
                  {app.contract.version === 2 && app.contract.passed !== true && (
                    <Badge className="bg-flaeche-3 text-gefahr">{t('apps.contractUnchecked')}</Badge>
                  )}
                  <span className="ziffern-tabellarisch">
                    {t('apps.trialDaysShort', { days: app.trialDays })}
                  </span>
                </div>
                <Link
                  to={`/settings/apps/${encodeURIComponent(app.slug)}`}
                  aria-label={t('apps.editApp', { name: app.name })}
                  className={LINK_BUTTON}
                >
                  {t('apps.edit')}
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p className="mt-3 text-sm text-leise">{t('apps.footnote')}</p>
    </div>
  );
}
