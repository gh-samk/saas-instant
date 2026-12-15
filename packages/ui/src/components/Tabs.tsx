import { useId, useRef, useState, type ReactNode } from 'react';

export interface TabsEntry {
  key: string;
  title: string;
  content: ReactNode;
}

/**
 * Barrierefreie Tabs: role=tablist/tab/tabpanel, Pfeiltasten-Navigation,
 * aria-selected. Roving tabindex (nur der aktive Tab ist fokussierbar).
 */
export function Tabs({
  entries,
  startKey,
}: {
  entries: TabsEntry[];
  /** Anfangs aktiver Reiter (per Schlüssel); Standard: erster. */
  startKey?: string;
}) {
  const [active, setActive] = useState(() => {
    const i = entries.findIndex((e) => e.key === startKey);
    return i >= 0 ? i : 0;
  });
  const basisId = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);

  function onKey(e: React.KeyboardEvent) {
    if (['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const direction = e.key === 'ArrowRight' ? 1 : -1;
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? entries.length - 1
            : (active + direction + entries.length) % entries.length;
      setActive(next);
      refs.current[next]?.focus();
    }
  }

  return (
    <div>
      {/* Unter 640 px eine Zeile zum Wischen; der Verlauf rechts zeigt, dass es weitergeht. */}
      <div className="-mx-2 -my-1 scroll-px-2 overflow-x-auto px-2 py-1 max-sm:[mask-image:linear-gradient(to_right,black_calc(100%-20px),transparent)]">
        <div
          role="tablist"
          className="inline-flex gap-1 rounded-[10px] border border-rahmen bg-flaeche-3 p-[3px] max-sm:w-max max-sm:flex-nowrap max-sm:pr-5"
          onKeyDown={onKey}
        >
          {entries.map((e, i) => {
            const selected = i === active;
            return (
              <button
                key={e.key}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                role="tab"
                id={`${basisId}-tab-${i}`}
                aria-selected={selected}
                aria-controls={`${basisId}-panel-${i}`}
                tabIndex={selected ? 0 : -1}
                onClick={(ev) => {
                  setActive(i);
                  // Safari fokussiert Knöpfe beim Klicken nicht: den gewählten Reiter selbst in den Blick holen.
                  ev.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
                }}
                // Der Scroll-Container (Telefon) folgt jedem Fokus; jsdom kennt scrollIntoView nicht.
                onFocus={(ev) => ev.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })}
                className={`min-h-11 shrink-0 whitespace-nowrap rounded-lg px-4 py-1.5 text-sm font-semibold transition-colors lg:min-h-9 ${
                  selected
                    ? 'bg-flaeche text-text shadow-segment'
                    : 'text-leise hover:text-text'
                }`}
              >
                {e.title}
              </button>
            );
          })}
        </div>
      </div>
      {entries.map((e, i) => (
        <div
          key={e.key}
          role="tabpanel"
          id={`${basisId}-panel-${i}`}
          aria-labelledby={`${basisId}-tab-${i}`}
          hidden={i !== active}
          className="pt-4"
        >
          {e.content}
        </div>
      ))}
    </div>
  );
}
