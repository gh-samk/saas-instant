import { Check } from 'lucide-react';
import { useT } from '../i18n';

interface Props {
  /** Namen der Schritte. */
  steps: string[];
  /** 0-basiert. */
  activeIndex: number;
}

/**
 * Fortschrittsanzeige des Ersteinrichtungs-Wizards. Bewusst ohne Klick-
 * Interaktion: der Wizard erzwingt die lineare Reihenfolge.
 */
export function StepIndicator({ steps, activeIndex }: Props) {
  const t = useT();
  return (
    <div>
    {/* Ab `md` breiter als das Formular (max-w-xl): sechs Namen passen nicht in 36 rem. */}
    <ol className="flex items-start md:-mx-20" aria-label={t('components.stepIndicator.ariaLabel')}>
      {steps.map((name, i) => {
        const done = i < activeIndex;
        const current = i === activeIndex;
        const last = i === steps.length - 1;
        return (
          <li key={name} className={last ? 'flex flex-none flex-col' : 'flex flex-1 flex-col'}>
            {/* Kreis und Linie teilen sich eine Zeile, damit die Linie auf Kreismitte liegt. */}
            <div className="flex items-center">
              <span
                aria-current={current ? 'step' : undefined}
                className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-semibold ${
                  done
                    ? 'bg-primaer text-primaer-text'
                    : current
                      ? 'bg-primaer-soft text-primaer-softtext ring-2 ring-primaer'
                      : 'bg-flaeche-3 text-leise'
                }`}
              >
                {done ? <Check className="h-4 w-4" aria-hidden="true" /> : i + 1}
              </span>
              {!last && (
                <span
                  aria-hidden="true"
                  className={`mx-2 h-0.5 flex-1 rounded-full ${done ? 'bg-primaer' : 'bg-rahmen'}`}
                />
              )}
            </div>
            <span
              className={`mt-1.5 hidden max-w-28 text-xs leading-tight md:block ${
                current ? 'font-semibold text-text' : 'text-leise'
              }`}
            >
              {name}
            </span>
            <span className="sr-only">
              {t('components.stepIndicator.label')}{i + 1}: {name},{' '}
              {done ? t('components.stepIndicator.label2') : current ? t('components.stepIndicator.label3') : t('components.stepIndicator.label4')}
            </span>
          </li>
        );
      })}
    </ol>
    {/* Unter `md` stehen die Namen nicht unter den Kreisen; der aktuelle steht darunter. */}
    <p aria-hidden="true" className="mt-2 text-sm font-semibold text-text md:hidden">
      {steps[activeIndex]}
    </p>
    </div>
  );
}
