import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Select } from '@saas-instant/ui';
import { fetchPrices, type PriceListTier } from '../lib/api';
import { useT } from '../i18n';

/** Die aktiven Preisstufen der App; `tiers` ist `null`, solange sie laden oder der Abruf scheiterte. */
export function useActiveTiers(appSlug: string, enabled = true) {
  const [tiers, setTiers] = useState<PriceListTier[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled || appSlug === '') return;
    let active = true;
    setTiers(null);
    setFailed(false);
    fetchPrices(appSlug).then(
      (list) => active && setTiers(list.tiers.filter((x) => !x.archived)),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [appSlug, enabled]);
  return { tiers, failed };
}

/**
 * Pflichtfeld „Preisstufe" für alles, was ein Abo zahlend macht. Hat die App
 * keine aktive Stufe, steht stattdessen ein Hinweis mit Knopf zum Reiter
 * „Preise" der App; der Aufrufer sperrt dann das Absenden (`tiers.length === 0`).
 */
export function PriceTierField({
  id,
  appSlug,
  tiers,
  failed,
  value,
  onChange,
  invalid = false,
  archived = false,
}: {
  id: string;
  appSlug: string;
  tiers: PriceListTier[] | null;
  failed: boolean;
  value: string;
  onChange: (key: string) => void;
  /** Es wurde schon abgeschickt, ohne zu wählen. */
  invalid?: boolean;
  /** Die bisherige Stufe des Abos ist archiviert. */
  archived?: boolean;
}) {
  const t = useT();
  const navigate = useNavigate();
  if (failed) {
    return (
      <p role="alert" className="text-sm text-gefahr">
        {t('apps.addTiersFailed')}
      </p>
    );
  }
  if (tiers !== null && tiers.length === 0) {
    return (
      <div
        id={`${id}-none`}
        role="status"
        className="flex flex-wrap items-center gap-3 rounded-lg border border-rahmen bg-flaeche-2 p-3 text-sm text-text"
      >
        <span>{t('apps.addNoTiers')}</span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="min-h-11 lg:min-h-8"
          onClick={() => navigate(`/settings/apps/${encodeURIComponent(appSlug)}`)}
        >
          {t('apps.addNoTiersButton')}
        </Button>
      </div>
    );
  }
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-text">
        {t('apps.addTier')} <span aria-hidden="true">*</span>
      </label>
      {archived && <p className="mb-1 text-sm text-leise">{t('apps.priceTierArchived')}</p>}
      <Select
        id={id}
        value={value}
        required
        aria-invalid={invalid && value === '' ? true : undefined}
        disabled={tiers === null}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{t('apps.addTierPick')}</option>
        {(tiers ?? []).map((x) => (
          <option key={x.key} value={x.key}>
            {x.label}
          </option>
        ))}
      </Select>
      {invalid && value === '' && (
        <p role="alert" className="mt-1 text-sm text-gefahr">
          {t('apps.priceTierRequired')}
        </p>
      )}
    </div>
  );
}
