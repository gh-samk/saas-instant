/**
 * Klassen, die an mehreren Stellen gleich aussehen müssen. Alles davon setzt
 * sich ausschließlich aus Tokens und Tailwind-Utilities zusammen — kein
 * eigener Farb- oder Größenwert (R7).
 */

/**
 * Textschaltfläche („wie ein Link"), z. B. „Zurück zur Anmeldung".
 *
 * Bewusst dauerhaft unterstrichen statt nur beim Überfahren: Standen zwei
 * gleichrangige Sekundäraktionen nebeneinander, sah nur die gerade überfahrene
 * klickbar aus, die andere wirkte wie Fließtext (Finding DW3). Beide Aktionen
 * tragen deshalb dieselbe Klasse. Beim Überfahren wechselt nur die Farbe
 * (Token `primaer-hover`), die Unterstreichung bleibt — sonst entstünde beim
 * Zeigen wieder ein Unterschied zwischen den beiden.
 */
export const TEXT_BUTTON =
  'text-primaer underline underline-offset-2 hover:text-primaer-hover';

/**
 * Bedienelement mit Knopf-Optik für Stellen, an denen ein `<Link>` oder ein
 * `<button>` eine Handlung auslöst („Zurück", „Bearbeiten", „Erneut senden").
 * Gleiches Aussehen wie `Button variant="secondary" size="sm"`; für Links, weil
 * `Button` nur ein `<button>` rendert. Mindestens 44 px Trefferfläche auf dem
 * Telefon. Verweise im Fließtext bleiben bei `TEXT_BUTTON`.
 */
export const LINK_BUTTON =
  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-rahmen-ui bg-flaeche px-3 py-1 text-sm font-semibold text-text no-underline transition-colors duration-150 hover:bg-flaeche-3 lg:min-h-8';

/** Eigenständige Handlung, auch mit Symbol — Knopf-Optik, nie Fließtext. */
export const TEXT_BUTTON_ACTION = LINK_BUTTON;

/** Wie `TEXT_BUTTON_ACTION`; Name bleibt für die bestehenden Stellen in Zeilen und Sätzen. */
export const TEXT_BUTTON_TOUCH = LINK_BUTTON;
