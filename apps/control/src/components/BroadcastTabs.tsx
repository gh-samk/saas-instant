import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { t, useT } from '../i18n';

/**
 * Die Reiterleiste des Bereichs „Mitteilungen": die Mitteilung selbst und das Mail-Protokoll.
 *
 * ES SIND LINKS, KEINE KNÖPFE: Jeder Reiter wechselt die Route. Ein Link lässt sich mit der mittleren Maustaste in einen
 * neuen Tab öffnen, und eine Bildschirmleserin hört „Link, aktuelle Seite" statt „Schalter gedrückt".
 */

const TABS = [
  { path: '/broadcast', label: t('components.broadcastTabs.label'), adminOnly: false },
  // Das Mail-Protokoll ist nur für Admins; die Rolle Mitarbeit (Modus portal) sieht den Reiter nicht.
  { path: '/broadcast/mail-log', label: t('components.broadcastTabs.label2'), adminOnly: true },
] as const;

export function BroadcastTabs() {
  const t = useT();
  // Das Mail-Protokoll ist nur für Admins; die Rolle Mitarbeit (Modus portal) sieht den Reiter nicht.
  const staff = useAuth().state?.accessRole === 'staff';
  const { pathname } = useLocation();

  return (
    // Unter 640 px eine Zeile zum Wischen; der Verlauf rechts zeigt, dass es weitergeht.
    <div className="-mx-2 mb-4 scroll-px-2 overflow-x-auto px-2 py-1 max-sm:[mask-image:linear-gradient(to_right,black_calc(100%-20px),transparent)]">
      <nav
        aria-label={t('components.broadcastTabs.ariaLabel')}
        className="inline-flex gap-1 rounded-[10px] border border-rahmen bg-flaeche-3 p-[3px] max-sm:w-max max-sm:flex-nowrap max-sm:pr-5"
      >
        {TABS.filter((tabs) => !(staff && tabs.adminOnly)).map((tabs) => {
          // GENAUER VERGLEICH, keine Präfixprüfung: `/broadcast` ist Präfix von `/broadcast/mail-log`.
          const active = pathname === tabs.path;
          return (
            <Link
              key={tabs.path}
              to={tabs.path}
              aria-current={active ? 'page' : undefined}
              onFocus={(e) => e.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })}
              className={`inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-lg px-3 py-1.5 text-sm lg:inline-block lg:min-h-0 font-semibold transition-colors ${
                active
                  ? 'bg-flaeche text-text shadow-segment'
                  : 'text-leise hover:text-text'
              }`}
            >
              {tabs.label}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
