import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { LayoutGrid, Plus } from 'lucide-react';
import { Button, Card, EmptyState, Skeleton, useToast } from '@saas-instant/ui';
import {
  fetchAppSettings,
  fetchInstances,
  fetchSubscriptions,
  type AppSettings,
  type InstanceListEntry,
  type Subscription,
} from '../lib/api';
import { COMPANY_STATUS, PAYMENT_INTERVAL_LABEL } from '../lib/company-status';
import { daysUntil } from '../utils/due-date';
import { formatDate } from '../utils/date';
import { LINK_BUTTON } from '../lib/styles';
import { useT, type TFunction } from '../i18n';
import { AppIcon } from './AppIcon';
import { CompanyStatusBadge } from './CompanyStatusBadge';
import { InstanceStatusBadge } from './InstanceStatusBadge';
import { SubscriptionAddDialog } from './SubscriptionAddDialog';
import { SubscriptionPhaseDialog } from './SubscriptionPhaseDialog';
import { TrialExtendDialog } from './TrialExtendDialog';

type Dialogs =
  | { kind: 'add' }
  | { kind: 'phase'; subscription: Subscription }
  | { kind: 'extend'; subscription: Subscription };

/** Die Zeilen unter dem Phasen-Abzeichen: Beginn, Ende der Testphase, Hinweise zu Pause und Archiv. */
function PhaseDetails({ subscription: s, t }: { subscription: Subscription; t: TFunction }) {
  const lines: string[] = [];
  if (s.awaitingApproval) lines.push(t('apps.awaitingApproval'));
  if (s.awaitingConfirmation) lines.push(t('apps.awaitingConfirmation'));
  if (s.phase === 'trial' && s.trialEndsAt) {
    const left = daysUntil(s.trialEndsAt);
    lines.push(
      `${t('apps.trialEnds', { date: formatDate(s.trialEndsAt) })} · ${
        left >= 0 ? t('apps.trialDaysLeft', { count: left }) : t('apps.trialOver')
      }`,
    );
  } else if (s.phase === 'paused') {
    lines.push(t('apps.pausedInfo'));
  } else if (s.phase === 'ended') {
    lines.push(t('apps.archivedInfo'));
  } else if (s.startedAt && (s.phase === 'paying' || s.phase === 'exempt')) {
    lines.push(t('apps.since', { date: formatDate(s.startedAt) }));
  }
  return (
    <>
      {lines.map((line) => (
        <p key={line} className="mt-1 text-sm text-leise">
          {line}
        </p>
      ))}
    </>
  );
}

/** Laufende Version der Instanz und, wenn es etwas Neueres gibt, der Hinweis darauf. */
function VersionLines({ entry, t }: { entry: InstanceListEntry | undefined; t: TFunction }) {
  if (!entry || (entry.deployedVersion === null && !entry.updateAvailable)) return null;
  return (
    <p className="mt-1 text-leise">
      {entry.deployedVersion !== null
        ? t('apps.runningVersion', { version: entry.deployedVersion })
        : t('apps.runningVersionUnpinned')}
      {entry.updateAvailable && entry.latestVersion !== null && (
        <span className="font-medium text-bedenken-text">
          {' · '}
          {t('apps.updateAvailableHint', { version: entry.latestVersion })}
        </span>
      )}
    </p>
  );
}

/** Reiter „Apps" der Organisation: ihre Abos mit Phase, Preisstufe, Instanz und den Handlungen dazu. */
export function SubscriptionsCard({ companyId, onChanged }: { companyId: string; onChanged?: () => void }) {
  const t = useT();
  const toast = useToast();
  const [subs, setSubs] = useState<Subscription[] | null>(null);
  const [failed, setFailed] = useState(false);
  /** Icons, Demo-Schalter und Testdauer je App; scheitert der Abruf, bleibt die Liste ohne Icons nutzbar. */
  const [apps, setApps] = useState<AppSettings[]>([]);
  /** Instanz je App (Slug): volle Adresse und Version; die Abo-Antwort kennt nur die Subdomain. Ohne Abruf bleibt die Subdomain. */
  const [entries, setEntries] = useState<Record<string, InstanceListEntry>>({});
  const [dialog, setDialog] = useState<Dialogs | null>(null);

  const load = useCallback(() => {
    setFailed(false);
    fetchSubscriptions(companyId).then(setSubs, () => setFailed(true));
  }, [companyId]);
  useEffect(load, [load]);
  useEffect(() => {
    fetchAppSettings().then(setApps, () => undefined);
  }, []);
  useEffect(() => {
    if (subs === null) return;
    fetchInstances('exclude', companyId).then(
      (list) => setEntries(Object.fromEntries(list.map((i) => [i.appSlug, i]))),
      () => undefined,
    );
  }, [companyId, subs]);

  const appOf = (slug: string) => apps.find((a) => a.slug === slug);
  const tierLabel = (s: Subscription) =>
    s.priceTier === null ? t('apps.noTier') : (s.priceTierLabel ?? s.priceTier);

  /** Nach jeder Handlung neu laden: Phase, Instanz und Testende ändern sich zusammen. */
  function done(message: string) {
    setDialog(null);
    toast.show(message);
    load();
    onChanged?.();
  }

  if (failed) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-gefahr">
        <span>{t('apps.subsLoadError')}</span>
        <Button variant="secondary" size="sm" onClick={load}>
          {t('apps.retry')}
        </Button>
      </div>
    );
  }

  const used = new Set((subs ?? []).map((s) => s.appSlug));
  const free = apps.filter((a) => !used.has(a.slug));

  return (
    <Card className="p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-text">{t('apps.subsTitle')}</h2>
        <Button onClick={() => setDialog({ kind: 'add' })} disabled={subs === null}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t('apps.addSub')}
        </Button>
      </div>

      {subs === null ? (
        <Skeleton className="h-32 w-full" />
      ) : subs.length === 0 ? (
        <EmptyState title={t('apps.subsEmptyTitle')} notice={t('apps.subsEmptyNotice')} Icon={LayoutGrid} />
      ) : (
        <ul aria-label={t('apps.subsLabel')} className="divide-y divide-rahmen">
          {subs.map((s) => {
            const app = appOf(s.appSlug);
            return (
              <li
                key={s.id}
                className="grid gap-x-4 gap-y-3 py-4 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,1.5fr)_minmax(0,1.6fr)_minmax(0,1fr)_minmax(15rem,1.6fr)_auto] lg:items-start"
              >
                <div className="flex items-center gap-3">
                  <AppIcon name={s.appName} iconUrl={app?.iconUrl} size="sm" />
                  <span className="min-w-0 break-words font-semibold text-text [hyphens:auto]" lang="de">{s.appName}</span>
                </div>
                <div>
                  <CompanyStatusBadge status={s.phase} />
                  <PhaseDetails subscription={s} t={t} />
                </div>
                <div className="text-sm">
                  <p className="font-medium text-text">
                    <span className="text-leise lg:hidden">{t('apps.subsColTier')}: </span>
                    {tierLabel(s)}
                  </p>
                  {s.paymentInterval && (
                    <p className="text-leise">{PAYMENT_INTERVAL_LABEL[s.paymentInterval]}</p>
                  )}
                </div>
                <div className="min-w-0 text-sm">
                  {s.instanceDeletedAt ? (
                    <p className="text-leise">{t('apps.instanceDeleted', { date: formatDate(s.instanceDeletedAt) })}</p>
                  ) : s.instanceStatus ? (
                    <>
                      {s.instanceSubdomain !== null && (
                        <p className="mb-1 break-words text-text">
                          {/* Umbruch nur an Punkten, damit „.com“ nicht zerrissen wird. */}
                          {(entries[s.appSlug]?.url.replace(/^https?:\/\//, '') ?? s.instanceSubdomain).split('.').map((part, i) => (
                            <span key={i}>
                              {i > 0 && <>.<wbr /></>}
                              {part}
                            </span>
                          ))}
                        </p>
                      )}
                      <InstanceStatusBadge status={s.instanceStatus} />
                      <VersionLines entry={entries[s.appSlug]} t={t} />
                    </>
                  ) : (
                    <p className="text-leise">{t('apps.noInstance')}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2 lg:justify-end">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="min-h-11 lg:min-h-8"
                    disabled={s.awaitingApproval}
                    aria-label={t('apps.changePhaseFor', { name: s.appName })}
                    onClick={() => setDialog({ kind: 'phase', subscription: s })}
                  >
                    {t('apps.changePhase')}
                  </Button>
                  {s.instanceStatus && !s.instanceDeletedAt && (
                    <Link
                      to={{ pathname: `/companies/${companyId}`, search: `?tab=instance&app=${encodeURIComponent(s.appSlug)}` }}
                      className={`${LINK_BUTTON} min-h-11 lg:min-h-8`}
                      aria-label={t('apps.openInstanceFor', { name: s.appName })}
                    >
                      {t('apps.openInstance')}
                    </Link>
                  )}
                  {s.phase === 'trial' && s.trialEndsAt && (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="min-h-11 lg:min-h-8"
                      aria-label={t('apps.extendTrialFor', { name: s.appName })}
                      onClick={() => setDialog({ kind: 'extend', subscription: s })}
                    >
                      {t('apps.extendTrial')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-4 text-sm text-leise">{t('apps.subsFootnote')}</p>

      {dialog?.kind === 'add' && (
        <SubscriptionAddDialog
          companyId={companyId}
          apps={free}
          onClose={() => setDialog(null)}
          onDone={(created) => done(t('apps.addDone', { name: created.appName }))}
        />
      )}
      {dialog?.kind === 'phase' && (
        <SubscriptionPhaseDialog
          subscription={dialog.subscription}
          demoEnabled={appOf(dialog.subscription.appSlug)?.demoEnabled ?? true}
          onClose={() => setDialog(null)}
          onDone={(changed, noteFailed) =>
            done(
              noteFailed
                ? t('apps.phaseNoteFailed')
                : t('apps.phaseDone', { name: changed.appName, phase: COMPANY_STATUS[changed.phase].label }),
            )
          }
        />
      )}
      {dialog?.kind === 'extend' && (
        <TrialExtendDialog
          subscription={dialog.subscription}
          standardDays={appOf(dialog.subscription.appSlug)?.trialDays ?? null}
          onClose={() => setDialog(null)}
          onDone={(changed, notifyIssue) =>
            done(
              [
                t('apps.extendDone', {
                  name: changed.appName,
                  date: changed.trialEndsAt ? formatDate(changed.trialEndsAt) : '',
                }),
                notifyIssue,
              ]
                .filter(Boolean)
                .join(' '),
            )
          }
        />
      )}
    </Card>
  );
}
