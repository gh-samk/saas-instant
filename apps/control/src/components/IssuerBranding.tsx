import { useRef, useState } from 'react';
import { validateAccentColor } from '@saas-instant/shared';
import { Button, useToast } from '@saas-instant/ui';
import {
  deleteIssuerLogo,
  publicLogoUrl,
  uploadIssuerLogo,
  type BrandImageSlug,
  type IssuerLogoInfo,
  type SecondFactorEvidence,
} from '../lib/api';
import { useSecondFactorEvidence } from '../lib/second-factor';
import { SecondFactorEvidenceDialog } from './SecondFactorEvidenceDialog';
import { errorText } from '../lib/api-client';
import {
  DEFAULT_ACCENT,
  PREVIEW_DARK_BACKGROUND,
  PREVIEW_LIGHT_BACKGROUND,
  formatRatio,
  lightAccentTokens,
  darkAccentTokens,
} from '../lib/accent';
import { readImageSize, validateIconSize, validateLogoFile } from '../lib/issuer-logo';
import { useT } from '../i18n';

/** Normalisiert Eingaben wie „0369A1" zu „#0369a1" (nur das Raute-Zeichen wird ergänzt). */
export function normalizeHexInput(raw: string): string {
  const v = raw.trim();
  return v === '' || v.startsWith('#') ? v : `#${v}`;
}

/** Ergebnis der Akzentprüfung für die Anzeige und die Speichersperre. */
export function accentCheck(hex: string) {
  return validateAccentColor(hex);
}

/** Die vier Markenbilder: Beschriftung, Hinweis, Vorschaugrund und ob sie quadratisch sein müssen. */
const IMAGE_FIELDS: {
  slug: BrandImageSlug;
  key: 'logo' | 'logoDark' | 'icon' | 'iconDark';
  label: 'imgLogo' | 'imgLogoDark' | 'imgIcon' | 'imgIconDark';
  hint: 'imgHintLogo' | 'imgHintLogoDark' | 'imgHintIcon' | 'imgHintIconDark';
  dark: boolean;
  square: boolean;
  inputId: string;
}[] = [
  { slug: 'logo', key: 'logo', label: 'imgLogo', hint: 'imgHintLogo', dark: false, square: false, inputId: 'firma-logo-datei' },
  { slug: 'logo-dark', key: 'logoDark', label: 'imgLogoDark', hint: 'imgHintLogoDark', dark: true, square: false, inputId: 'firma-logo-dunkel-datei' },
  { slug: 'icon', key: 'icon', label: 'imgIcon', hint: 'imgHintIcon', dark: false, square: true, inputId: 'firma-icon-datei' },
  { slug: 'icon-dark', key: 'iconDark', label: 'imgIconDark', hint: 'imgHintIconDark', dark: true, square: true, inputId: 'firma-icon-dunkel-datei' },
];

/** Ein Markenbild: Vorschau auf dem passenden Grund, Ersetzen und Entfernen (je mit eigenem Nachweis-Dialog). */
function ImageField({
  field,
  info,
  onChanged,
  totpPossible,
}: {
  field: (typeof IMAGE_FIELDS)[number];
  info: IssuerLogoInfo | null | undefined;
  onChanged: () => Promise<void> | void;
  totpPossible: boolean;
}) {
  const t = useT();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // [M12] Hochladen und Entfernen stehen hinter dem zweiten Faktor. Der
  // Upload ist ein rohes Bild, der Nachweis geht deshalb als Kopf mit; die
  // Handlung wird für die Wiederholung nach dem Dialog gemerkt.
  const evidenceState = useSecondFactorEvidence();
  const [pending, setPending] = useState<
    { kind: 'upload'; file: File } | { kind: 'remove' } | null
  >(null);
  const label = t(`firma.${field.label}`);
  const has = info?.hasLogo === true;
  const src = has ? publicLogoUrl(info?.sha256, field.slug) : null;

  async function chooseFile(file: File | undefined) {
    if (!file) return;
    let problem: string | null = null;
    const fileProblem = validateLogoFile(file);
    if (fileProblem) {
      problem = t(
        fileProblem === 'type' ? 'firma.imgErrType' : fileProblem === 'size' ? 'firma.imgErrSize' : 'firma.imgErrEmpty',
      );
    } else if (field.square) {
      const size = await readImageSize(file);
      const iconProblem = validateIconSize(size);
      if (iconProblem === 'unreadable') problem = t('firma.imgErrUnreadable');
      else if (iconProblem === 'not_square') {
        problem = t('firma.imgErrSquare', { width: size!.width, height: size!.height });
      } else if (iconProblem === 'too_small') problem = t('firma.imgErrSmall');
      else if (iconProblem === 'too_large') problem = t('firma.imgErrLarge');
    }
    if (problem) {
      setError(problem);
      if (fileInput.current) fileInput.current.value = '';
      return;
    }
    await run({ kind: 'upload', file });
  }

  async function run(
    action: { kind: 'upload'; file: File } | { kind: 'remove' },
    evidence?: SecondFactorEvidence,
  ) {
    setError(null);
    setBusy(true);
    try {
      if (action.kind === 'upload') await uploadIssuerLogo(action.file, evidence, field.slug);
      else await deleteIssuerLogo(evidence, field.slug);
      evidenceState.close();
      setPending(null);
      await onChanged();
      toast.show(action.kind === 'upload' ? t('firma.imgUploaded') : t('firma.imgRemoved'));
    } catch (f) {
      if (evidenceState.handle(f, evidence)) {
        setPending(action);
        return;
      }
      evidenceState.close();
      setPending(null);
      setError(
        errorText(f, action.kind === 'upload' ? t('firma.imgUploadFailed') : t('firma.imgRemoveFailed')),
      );
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  return (
    <section
      aria-labelledby={`${field.inputId}-titel`}
      className="rounded-lg border border-rahmen bg-flaeche p-4"
    >
      <h4 id={`${field.inputId}-titel`} className="text-sm font-semibold text-text">
        {label}
      </h4>
      <p className="mb-3 mt-1 text-sm text-leise">{t(`firma.${field.hint}`)}</p>
      <div
        className="mb-3 grid h-24 place-items-center rounded-md border border-rahmen p-2"
        style={{ background: field.dark ? PREVIEW_DARK_BACKGROUND : PREVIEW_LIGHT_BACKGROUND }}
      >
        {src ? (
          <img
            src={src}
            alt={t('firma.imgPreviewAlt', { label })}
            className="max-h-[72px] max-w-full object-contain"
          />
        ) : (
          <span className={`text-sm ${field.dark ? 'text-white/70' : 'text-[rgb(66,80,100)]'}`}>{t('firma.imgNone')}</span>
        )}
      </div>
      <input
        ref={fileInput}
        id={field.inputId}
        type="file"
        accept="image/png,image/jpeg"
        hidden
        onChange={(e) => void chooseFile(e.target.files?.[0])}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          loading={busy}
          aria-label={t('firma.imgAction', { action: has ? t('firma.imgReplace') : t('firma.imgChoose'), label })}
          onClick={() => fileInput.current?.click()}
        >
          {has ? t('firma.imgReplace') : t('firma.imgChoose')}
        </Button>
        {has && (
          <Button
            variant="ghost"
            disabled={busy}
            aria-label={t('firma.imgAction', { action: t('firma.imgRemove'), label })}
            onClick={() => void run({ kind: 'remove' })}
          >
            {t('firma.imgRemove')}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm text-gefahr">
          {error}
        </p>
      )}
      <SecondFactorEvidenceDialog
        open={evidenceState.open}
        title={t('firma.logoEvidenceTitle')}
        declaration={t('firma.logoEvidenceDeclaration')}
        totpPossible={totpPossible}
        loading={busy}
        error={evidenceState.error}
        onCancel={() => {
          evidenceState.close();
          setPending(null);
        }}
        onConfirm={(evidence) => {
          if (pending) void run(pending, evidence);
        }}
      />
    </section>
  );
}

export function IssuerBranding({
  logo,
  logoDark,
  icon,
  iconDark,
  accent,
  onAccentChange,
  onLogoChanged,
  totpPossible = false,
}: {
  logo: IssuerLogoInfo | null;
  logoDark?: IssuerLogoInfo | null;
  icon?: IssuerLogoInfo | null;
  iconDark?: IssuerLogoInfo | null;
  accent: string;
  onAccentChange: (hex: string) => void;
  /** Nach Hochladen oder Entfernen eines Bildes: Elternkomponente lädt den Stand neu. */
  onLogoChanged: () => Promise<void> | void;
  /** Ob der Nachweis-Dialog den Umschalter auf die Authenticator-App anbietet. */
  totpPossible?: boolean;
}) {
  const t = useT();
  const infos = { logo, logoDark, icon, iconDark };

  const check = accentCheck(accent);
  const hexValid = check.error !== 'format';
  const accentError =
    check.error === 'format'
      ? t('firma.accentErrFormat')
      : check.error === 'contrast'
        ? t('firma.accentErrContrast', { ratio: formatRatio(check.contrastOnWhite ?? 0) })
        : null;
  const pickerValue = hexValid ? accent.toLowerCase() : DEFAULT_ACCENT;

  const previewLight = hexValid ? lightAccentTokens(accent.toLowerCase()) : null;
  const previewDark =
    hexValid && check.accentOnDark ? darkAccentTokens(check.accentOnDark) : null;

  return (
    <>
      <section
        aria-labelledby="firma-logo-titel"
        className="mb-4 rounded-lg border border-rahmen bg-flaeche p-5"
      >
        <h3 id="firma-logo-titel" className="text-base font-semibold text-text">
          {t('firma.logoHeading')}
        </h3>
        <p className="mb-3 mt-1 text-sm text-leise">{t('firma.logoHint')}</p>
        <div className="grid gap-3 lg:grid-cols-2">
          {IMAGE_FIELDS.map((field) => (
            <ImageField
              key={field.slug}
              field={field}
              info={infos[field.key]}
              onChanged={onLogoChanged}
              totpPossible={totpPossible}
            />
          ))}
        </div>
      </section>

      <div>
        <section
          aria-labelledby="firma-akzent-titel"
          className="rounded-lg border border-rahmen bg-flaeche p-5"
        >
          <h3 id="firma-akzent-titel" className="text-base font-semibold text-text">
            {t('firma.accentHeading')}
          </h3>
          <p className="mb-3 mt-1 text-sm text-leise">{t('firma.accentHint')}</p>
          <label htmlFor="firma-akzent" className="mb-1 block text-sm font-medium text-text">
            {t('firma.accentHex')}
          </label>
          <div className="flex items-center gap-2">
            <input
              id="firma-akzent"
              value={accent}
              maxLength={7}
              spellCheck={false}
              autoCapitalize="off"
              aria-invalid={accentError ? true : undefined}
              aria-describedby={accentError ? 'firma-akzent-meldung' : 'firma-akzent-ok'}
              onChange={(e) => onAccentChange(normalizeHexInput(e.target.value))}
              className="w-32 rounded-lg border border-rahmen-ui bg-flaeche px-3 py-2 font-mono text-text focus:border-primaer"
            />
            <input
              type="color"
              aria-label={t('firma.accentPicker')}
              value={pickerValue}
              onChange={(e) => onAccentChange(e.target.value)}
              className="h-10 w-12 cursor-pointer rounded-md border border-rahmen-ui bg-flaeche p-1"
            />
            <Button
              variant="ghost"
              size="sm"
              disabled={accent.toLowerCase() === DEFAULT_ACCENT}
              onClick={() => onAccentChange(DEFAULT_ACCENT)}
            >
              {t('firma.accentReset')}
            </Button>
          </div>
          {accentError ? (
            <p id="firma-akzent-meldung" role="alert" className="mt-2 text-sm text-gefahr">
              {accentError}
            </p>
          ) : (
            <p id="firma-akzent-ok" className="mt-2 text-sm text-leise">
              {t('firma.accentOk', { ratio: formatRatio(check.contrastOnWhite ?? 0) })}
            </p>
          )}

          {previewLight && (
            <div className="mt-4" role="group" aria-label={t('firma.accentPreview')}>
              <p className="mb-2 text-xs font-semibold uppercase tracking-[0.06em] text-still">
                {t('firma.accentPreview')}
              </p>
              <div
                className="flex flex-wrap items-center gap-3 rounded-md border border-rahmen p-3"
                style={{ background: PREVIEW_LIGHT_BACKGROUND }}
              >
                <span
                  data-testid="accent-preview-button"
                  className="rounded-md px-4 py-2 text-sm font-semibold"
                  style={{
                    background: previewLight['--farbe-primaer']!,
                    color: previewLight['--farbe-primaer-text']!,
                  }}
                >
                  {t('firma.accentPreviewButton')}
                </span>
                <span
                  data-testid="accent-preview-chip"
                  className="rounded-full border px-3 py-1 text-xs font-semibold"
                  style={{
                    background: previewLight['--farbe-primaer-soft']!,
                    color: previewLight['--farbe-primaer-softtext']!,
                    borderColor: previewLight['--farbe-primaer-softrahmen']!,
                  }}
                >
                  {t('firma.accentPreviewChip')}
                </span>
              </div>
              {previewDark && (
                <div
                  className="mt-2 flex flex-wrap items-center gap-3 rounded-md border border-rahmen p-3"
                  style={{ background: PREVIEW_DARK_BACKGROUND }}
                >
                  <span
                    className="rounded-md px-4 py-2 text-sm font-semibold"
                    style={{
                      background: previewDark['--farbe-primaer']!,
                      color: previewDark['--farbe-primaer-text']!,
                    }}
                  >
                    {t('firma.accentPreviewDark')}
                  </span>
                  <span
                    className="rounded-full border px-3 py-1 text-xs font-semibold"
                    style={{
                      background: previewDark['--farbe-primaer-soft']!,
                      color: previewDark['--farbe-primaer-softtext']!,
                      borderColor: previewDark['--farbe-primaer-softrahmen']!,
                    }}
                  >
                    {t('firma.accentPreviewChip')}
                  </span>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

    </>
  );
}
