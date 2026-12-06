import { useCallback, useEffect, useState } from 'react';
import { Mail, X } from 'lucide-react';
import {
  Button,
  Card,
  Dialog,
  EmptyState,
  FilterChips,
  IconButton,
  Select,
  Skeleton,
  StatusPill,
  Table,
  type StatusKind,
} from '@saas-instant/ui';
import { useAuth } from '../context/AuthContext';
import { BroadcastTabs } from '../components/BroadcastTabs';
import { CardList, CardListItem, useWideList } from '../components/CardList';
import { Field } from '../components/DetailBlock';
import { CompanyPicker } from '../components/CompanyPicker';
import { useBroadcastNumbers } from '../lib/broadcast-numbers';
import { useT } from '../i18n';
import { errorText } from '../lib/api-client';
import {
  fetchAppSettings,
  fetchMailLog,
  fetchMailLogDetail,
  type AppSettings,
  type MailLogDetail,
  type MailLogEntry,
  type MailLogPage as MailLogData,
  type MailLogStatus,
} from '../lib/api';
import { tableRow, tableText } from '../lib/density';
import { formatDate } from '../utils/date';

type StatusFilter = MailLogStatus | 'all';

const STATUS_KIND: Record<MailLogStatus, StatusKind> = {
  sent: 'confirmed',
  pending: 'attention',
  failed: 'problem',
};

function StatusBadge({ status }: { status: MailLogStatus }) {
  const t = useT();
  const label =
    status === 'sent'
      ? t('mailprotokoll.statusSent')
      : status === 'pending'
        ? t('mailprotokoll.statusPending')
        : t('mailprotokoll.statusFailed');
  return <StatusPill kind={STATUS_KIND[status]}>{label}</StatusPill>;
}

/**
 * Das Mail-Protokoll: alle Systemmails (nur lesen, nur Admin — das erzwingt
 * der Server, hier erscheint seine Meldung). Der Wortlaut kommt als reiner
 * Text und wird als Text-Knoten gesetzt, nie als HTML.
 */
export function MailLogPage() {
  const t = useT();
  const { state } = useAuth();
  // Rolle „Mitarbeit" (Modus portal) darf das Protokoll nicht lesen; der Server lehnt es ohnehin ab.
  const staff = state?.accessRole === 'staff';
  const wide = useWideList();
  const { numbers } = useBroadcastNumbers();
  const [status, setStatus] = useState<StatusFilter>('all');
  const [appId, setAppId] = useState('');
  const [company, setCompany] = useState<{ id: string; name: string } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<MailLogData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [apps, setApps] = useState<AppSettings[]>([]);
  const [open, setOpen] = useState<MailLogEntry | null>(null);
  const [detail, setDetail] = useState<MailLogDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    setData(null);
    try {
      const result = await fetchMailLog({
        status: status === 'all' ? undefined : status,
        appId: appId === '' ? undefined : appId,
        companyId: company?.id,
        page,
      });
      setData(result);
    } catch (f) {
      setLoadError(errorText(f, t('mailprotokoll.loadError')));
    }
  }, [status, appId, company, page, t]);

  useEffect(() => {
    if (!staff) void load();
  }, [load, staff]);

  // Die Auswahl ist Beiwerk: scheitert der Abruf, bleibt „Alle Apps" und die Liste nutzbar.
  useEffect(() => {
    if (!staff) fetchAppSettings().then(setApps, () => undefined);
  }, [staff]);

  useEffect(() => {
    if (open === null) return;
    let live = true;
    setDetail(null);
    setDetailError(null);
    fetchMailLogDetail(open.id)
      .then((d) => live && setDetail(d))
      .catch((f) => live && setDetailError(errorText(f, t('mailprotokoll.detailLoadError'))));
    return () => {
      live = false;
    };
  }, [open, t]);

  function filter(next: () => void) {
    next();
    setPage(1);
  }

  const pagesCount = data === null ? 1 : Math.max(1, Math.ceil(data.total / data.perPage));

  const view = (e: MailLogEntry) => (
    <Button
      variant="secondary"
      className="px-3 py-1.5 text-sm"
      aria-label={t('mailprotokoll.viewLabel', { subject: e.subject })}
      onClick={() => setOpen(e)}
    >
      {t('mailprotokoll.view')}
    </Button>
  );

  if (staff) {
    return (
      <section aria-labelledby="maillog-title">
        <h1 id="maillog-title" className="mb-1 text-2xl font-semibold tracking-tight text-text">
          {t('rundmail.title')}
        </h1>
        <BroadcastTabs numbers={numbers} />
        <p role="alert" className="text-sm text-text">
          {t('mailprotokoll.adminOnly')}
        </p>
      </section>
    );
  }

  return (
    <section aria-labelledby="maillog-title">
      <h1 id="maillog-title" className="mb-1 text-2xl font-semibold tracking-tight text-text">
        {t('rundmail.title')}
      </h1>
      <BroadcastTabs numbers={numbers} />
      <h2 className="mb-1 text-lg font-semibold text-text">{t('mailprotokoll.title')}</h2>
      <p className="mb-4 text-sm text-leise">{t('mailprotokoll.hint')}</p>

      <div className="mb-4 flex flex-wrap items-end gap-x-4 gap-y-3">
        <FilterChips
          label={t('mailprotokoll.statusFilterLabel')}
          active={status}
          onSelect={(value) => filter(() => setStatus(value as StatusFilter))}
          chips={[
            { value: 'all', label: t('mailprotokoll.statusAll') },
            { value: 'sent', label: t('mailprotokoll.statusSent') },
            { value: 'pending', label: t('mailprotokoll.statusPending') },
            { value: 'failed', label: t('mailprotokoll.statusFailed') },
          ]}
        />
        <label className="flex flex-col gap-1 text-sm font-medium text-text">
          {t('mailprotokoll.appFilter')}
          <Select value={appId} onChange={(e) => filter(() => setAppId(e.target.value))}>
            <option value="">{t('mailprotokoll.appAll')}</option>
            {apps.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </label>
        <div className="flex items-center gap-1.5">
          <Button variant="secondary" onClick={() => setPickerOpen(true)}>
            {company === null
              ? t('mailprotokoll.companyChoose')
              : `${t('mailprotokoll.companyFilter')}: ${company.name}`}
          </Button>
          {company !== null && (
            <IconButton
              Icon={X}
              label={t('mailprotokoll.companyClear', { name: company.name })}
              onClick={() => filter(() => setCompany(null))}
            />
          )}
        </div>
      </div>

      {loadError !== null ? (
        <Card className="p-6">
          <p role="alert" className="mb-3 text-sm text-text">
            {loadError}
          </p>
          <Button variant="secondary" onClick={() => void load()}>
            {t('mailprotokoll.retry')}
          </Button>
        </Card>
      ) : data === null ? (
        <div aria-busy="true" className="space-y-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      ) : data.entries.length === 0 ? (
        <Card>
          <EmptyState Icon={Mail} title={t('mailprotokoll.emptyTitle')} notice={t('mailprotokoll.emptyHint')} />
        </Card>
      ) : (
        <>
          {wide ? (
            <Table
              columns={[
                t('mailprotokoll.columnDate'),
                t('mailprotokoll.columnRecipient'),
                t('mailprotokoll.columnSubject'),
                t('mailprotokoll.columnStatus'),
                t('mailprotokoll.columnApp'),
                t('mailprotokoll.columnCompany'),
                t('mailprotokoll.columnView'),
              ]}
              columnsOnlyReadAloud={[false, false, false, false, false, false, true]}
              variant="list"
              actionColumn
              minWidth="min-w-[960px]"
              label={t('mailprotokoll.tableCaption')}
            >
              {data.entries.map((e) => (
                <tr key={e.id}>
                  <td className={`${tableRow.compact} whitespace-nowrap ${tableText.compact.secondary}`}>
                    {formatDate(e.createdAt)}
                  </td>
                  <td className={`${tableRow.compact} break-words ${tableText.compact.primary}`}>{e.recipient}</td>
                  <td className={`${tableRow.compact} break-words ${tableText.compact.primary}`}>{e.subject}</td>
                  <td className={tableRow.compact}>
                    <StatusBadge status={e.status} />
                  </td>
                  <td className={`${tableRow.compact} ${tableText.compact.secondary}`}>{e.app?.name ?? '—'}</td>
                  <td className={`${tableRow.compact} break-words ${tableText.compact.secondary}`}>
                    {e.company?.name ?? '—'}
                  </td>
                  <td className={`${tableRow.compact} text-right`}>{view(e)}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <CardList label={t('mailprotokoll.tableCaption')}>
              {data.entries.map((e) => (
                <CardListItem key={e.id}>
                  <div className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-semibold text-text">{e.subject}</span>
                    <span className={`block break-words ${tableText.compact.secondary}`}>{e.recipient}</span>
                    <span className={`block break-words ${tableText.compact.secondary}`}>
                      {[e.app?.name, e.company?.name, formatDate(e.createdAt)].filter(Boolean).join(' · ')}
                    </span>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <StatusBadge status={e.status} />
                      {view(e)}
                    </div>
                  </div>
                </CardListItem>
              ))}
            </CardList>
          )}

          {pagesCount > 1 && (
            <nav
              aria-label={t('mailprotokoll.paginationLabel')}
              className="mt-4 flex flex-wrap items-center justify-between gap-3"
            >
              <Button variant="secondary" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>
                {t('mailprotokoll.back')}
              </Button>
              <span className="ziffern-tabellarisch text-sm text-leise">
                {t('mailprotokoll.pageOf', { page: data.page, pages: pagesCount })}
              </span>
              <Button variant="secondary" disabled={data.page >= pagesCount} onClick={() => setPage(data.page + 1)}>
                {t('mailprotokoll.next')}
              </Button>
            </nav>
          )}
        </>
      )}

      <Dialog
        open={open !== null}
        title={t('mailprotokoll.detailTitle')}
        size="lg"
        onClose={() => setOpen(null)}
        footer={
          <Button variant="secondary" onClick={() => setOpen(null)}>
            {t('mailprotokoll.detailClose')}
          </Button>
        }
      >
        {detailError !== null ? (
          <p role="alert" className="text-sm text-gefahr">
            {detailError}
          </p>
        ) : detail === null ? (
          <Skeleton className="h-32 w-full" />
        ) : (
          <>
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={t('mailprotokoll.fieldRecipient')}>{detail.recipient}</Field>
              <Field label={t('mailprotokoll.fieldSubject')}>{detail.subject}</Field>
              <Field label={t('mailprotokoll.fieldStatus')}>
                <StatusBadge status={detail.status} />
              </Field>
              <Field label={t('mailprotokoll.fieldCreated')}>{formatDate(detail.createdAt)}</Field>
              <Field label={t('mailprotokoll.fieldSent')}>
                {detail.sentAt === null ? '' : formatDate(detail.sentAt)}
              </Field>
              <Field label={t('mailprotokoll.fieldApp')}>{detail.app?.name ?? ''}</Field>
              <Field label={t('mailprotokoll.fieldCompany')}>{detail.company?.name ?? ''}</Field>
              <Field label={t('mailprotokoll.fieldError')}>
                {detail.errorClass === null
                  ? ''
                  : t('mailprotokoll.errorLine', { errorClass: detail.errorClass, count: detail.errorCount })}
              </Field>
            </dl>
            <h3 className="mb-1 mt-4 text-sm font-semibold text-text">{t('mailprotokoll.textLabel')}</h3>
            {/* Nur als Text-Knoten: der Wortlaut ist Serverinhalt und wird nie als HTML gesetzt. */}
            <pre
              tabIndex={0}
              aria-label={t('mailprotokoll.textLabel')}
              className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rahmen bg-flaeche-2 p-3 font-sans text-sm text-text"
            >
              {detail.text}
            </pre>
            <p className="mt-1 text-sm text-leise">{t('mailprotokoll.textHint')}</p>
          </>
        )}
      </Dialog>

      <CompanyPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onPick={(c) => {
          setPickerOpen(false);
          filter(() => setCompany({ id: c.id, name: c.name }));
        }}
      />
    </section>
  );
}
