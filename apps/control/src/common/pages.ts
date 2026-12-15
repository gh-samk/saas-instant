import { mailBrand } from '@saas-instant/shared';
/**
 * KLEINE HTML-SEITEN FÜR BESTÄTIGUNGSLINKS.
 *
 * ===========================================================================
 * WARUM DAS HIER UND NICHT IN DER OBERFLÄCHE STEHT
 * ===========================================================================
 *
 * Die Links werden AUS EINEM POSTFACH heraus angeklickt, von jemandem, der
 * kein Konto hat und keines bekommen soll. Eine Route, die dafür JSON
 * zurückgibt, zeigt im Browser eine geschweifte Klammer — das ist keine
 * Antwort auf „ist es jetzt bestätigt?".
 *
 * Die Seiten sind bewusst winzig, ohne Bilder, ohne Schriftarten von fremden
 * Servern, ohne JavaScript und ohne Zählpixel. Eine Bestätigung darf keine
 * Verbindung zu Dritten aufbauen.
 *
 * DER GLOBALE FEHLERFILTER antwortet mit JSON. Deshalb werfen die
 * Routen nicht, sondern rendern ihre Fehlerfälle selbst als Seite mit dem
 * passenden Status.
 */

/**
 * ===========================================================================
 * DIE FARBEN STEHEN HIER — UND ES SIND DIE ECHTEN PROJEKTWERTE
 * ===========================================================================
 *
 * Ein Design-Befund hat rohe Hex-Werte an dieser Stelle beanstandet, und zu
 * Recht: Anders als das PDF-Stylesheet landen diese Seiten in einem BROWSER.
 * Die Ausnahme, die für den Druck gilt, deckt sie nicht.
 *
 * WARUM SIE TROTZDEM NICHT AUS `packages/ui/src/tokens.css` GELESEN WERDEN:
 * Die Seite wird SERVERSEITIG gerendert und lädt kein Stylesheet — bewusst.
 * Sie wird aus einem fremden Postfach angeklickt, oft ohne Sitzung, manchmal
 * in einem Vorschaufenster; sie darf keine zweite Verbindung aufbauen, weder
 * für CSS noch für Schriften. Ein Backend-Bündel, das `tokens.css` einliest,
 * gäbe es dafür nicht: `nest build` hat keinen CSS-Loader.
 *
 * DIE AUFLÖSUNG IST NICHT „AUSNAHME", SONDERN „ABGESICHERTE ABSCHRIFT":
 * Die Werte unten sind Zeichen für Zeichen die aus `tokens.css`, und
 * `seiten.spec.ts` liest diese Datei und hält sie dagegen. Ändert jemand die
 * Marke, wird der Test rot und nennt beide Werte. Damit ist die Abschrift
 * genauso verbindlich wie ein Import — nur ohne die Verbindung nach draussen,
 * die es hier nicht geben darf.
 */
export const PAGES_TOKENS = {
  /** `--farbe-flaeche` — Karten. */
  surface: '#ffffff',
  /** `--farbe-flaeche-2` — Seitenhintergrund. */
  surface2: '#f8fafc',
  /** `--farbe-text` — Primärtext. */
  text: '#0f172a',
  /** `--farbe-text-leise` — Sekundärtext. */
  textMuted: '#425064',
  /** `--farbe-rahmen` — Standardrahmen. */
  layout: '#e2e8f0',
  /** `--farbe-primaer` — Akzent: Wortmarke, Knopf, Fokus. */
  primary: '#0369a1',
  /** `--farbe-primaer-hover` — Knopf unter dem Zeiger. */
  primaryHover: '#075985',
  /** `--farbe-gefahr` — Fehlermeldungen im Formular (Gefahr-Rot). */
  danger: '#b91c1c',
} as const;

/**
 * ===========================================================================
 * DIE SEITE SAGT JETZT, WESSEN SEITE SIE IST
 * ===========================================================================
 *
 * Vorher stand der Produktname ausschliesslich im `<title>`, also im Browsertab.
 * Auf der Seite selbst gab es weder Wortmarke noch Anbieterkennung: Wer aus
 * einem fremden Postfach hierher kam, konnte nur an der Adresszeile erkennen,
 * ob er am richtigen Ort ist. Das ist genau die Prüfung, die man von einer
 * Empfaengerin nicht verlangen sollte — und die eine Nachahmung am billigsten
 * unterlaeuft.
 *
 * Die Verweise (Manifest: `mail.legalLinks`) sind ABSOLUT und zeigen auf die Webseite des Betreibers. Relativ
 * gesetzt liefen sie gegen die Verwaltung: Deren nginx faengt jeden
 * unbekannten Pfad mit `index.html` ab, die Oberflaeche leitet auf `/` um, und
 * `/` liegt im geschuetzten Bereich. Wer aus dem Postfach auf „Datenschutz"
 * klickte, landete auf der ANMELDESEITE der Verwaltung — die verwirrendste
 * Antwort, die man geben kann.
 */

export function legalLinks(): readonly { text: string; url: string }[] {
  return mailBrand().links;
}

/**
 * @deprecated Die Verweise kommen aus dem Manifest (`mail.legalLinks`) und
 * stehen erst nach dem Start fest — `rechtslinks()` liefert den aktuellen
 * Stand. Diese Konstante ist die neutrale Vorgabe (keine Verweise).
 */
export const LEGAL_LINKS: readonly { text: string; url: string }[] = [];

/** Escaped alles, was den HTML-Kontext verlassen könnte. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * ===========================================================================
 * KOPF UND FUSS LIEGEN FREI [A.35]
 * ===========================================================================
 *
 * Kopf und Fuss liegen frei, damit eine Seite ihren eigenen Rumpf dazwischensetzen kann, ohne `page()` zu ueberladen.
 */
export function pagesHeader(heading: string): string {
  return [
    '<!doctype html>',
    '<html lang="de">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    // Suchmaschinen haben auf einer Seite mit Token in der Adresse nichts zu
    // suchen. Die RobotsMiddleware setzt zusätzlich den Header.
    '<meta name="robots" content="noindex, nofollow">',
    `<title>${escapeHtml(heading)} – ${escapeHtml(mailBrand().name)}</title>`,
    '<style>',
    // Die Marke als CSS-Variablen, wie in der Anwendung — nur eben hier
    // deklariert statt geladen. Herkunft und Absicherung: siehe oben.
    `:root{--farbe-flaeche:${PAGES_TOKENS.surface};`,
    `--farbe-flaeche-2:${PAGES_TOKENS.surface2};`,
    `--farbe-text:${PAGES_TOKENS.text};`,
    `--farbe-text-leise:${PAGES_TOKENS.textMuted};`,
    `--farbe-rahmen:${PAGES_TOKENS.layout};`,
    `--farbe-primaer:${PAGES_TOKENS.primary};`,
    `--farbe-primaer-hover:${PAGES_TOKENS.primaryHover};`,
    `--farbe-gefahr:${PAGES_TOKENS.danger};}`,
    // ===================================================================
    // DIE HAUSSCHRIFT, VOM EIGENEN SERVER
    // ===================================================================
    //
    // Die Regel lautet „keine Verbindung zu DRITTEN", nicht „keine
    // Schrift". Diese beiden Dateien liegen unter derselben Herkunft wie
    // die Seite selbst; die CSP der Verwaltung erlaubt genau das
    // (`font-src 'self'`, ops/nginx/sicherheitskopfzeilen.conf). Niemand
    // ausserhalb erfaehrt dadurch etwas.
    //
    // DER PFAD IST FEST UND DESHALB NICHT DER DER OBERFLÄCHE: Vite gibt
    // den Schriften im Bündel einen Hash im Namen. Die Oberfläche bekommt
    // ihn aus dem Bündel, diese Seite wird serverseitig als Zeichenkette
    // gebaut und kann ihn nicht kennen. `scripts/copy-fonts.mjs`
    // legt die lateinische Teilmenge beim Bauen unter festem Namen
    // in `public/` ab.
    //
    // `font-display:swap`: Die Seite ist sofort lesbar, auch wenn die
    // Schrift noch laedt oder gar nicht ankommt. Der Systemstapel bleibt
    // deshalb als Rueckfallebene stehen.
    "@font-face{font-family:'Inter';font-style:normal;",
    'font-weight:100 900;font-display:swap;',
    "src:url('/fonts/inter-latin-wght-normal.woff2') format('woff2');}",
    // OHNE DAS RAGT JEDES EINGABEFELD RECHTS HERAUS: `width:100%` plus
    // Polsterung plus Rahmen ergibt mehr als die Breite des Kastens, und der
    // rechte Abstand ist dann kleiner als der linke. Gemeldet am 07.09.2026.
    '*,*::before,*::after{box-sizing:border-box;}',
    "body{font-family:'Inter',system-ui,-apple-system,\"Segoe UI\",sans-serif;",
    'margin:0;padding:2rem 1.5rem 3rem;',
    'background:var(--farbe-flaeche-2);color:var(--farbe-text);}',
    '.sl-huelle{max-width:34rem;margin:0 auto;}',
    // KOPF: die Wortmarke als Text, wie im Mailrahmen. Kein Bild — ein Logo,
    // das nicht laedt, ist schlechter als gar keines.
    '.sl-marke{font-size:1.25rem;',
    'font-weight:700;color:var(--farbe-primaer);margin:0 0 1.25rem;}',
    'main{background:var(--farbe-flaeche);',
    'border:1px solid var(--farbe-rahmen);border-radius:8px;padding:2rem;}',
    // Überschriften: dieselbe Familie, nur über das Gewicht abgesetzt.
    'h1{font-size:1.5rem;font-weight:600;line-height:1.25;margin:0 0 1rem;}',
    'p{line-height:1.6;margin:0 0 .75rem;color:var(--farbe-text-leise);}',
    // Der Knopf trägt dieselbe Marke wie die Anwendung, ohne geladenes CSS.
    'button{font:inherit;font-weight:600;cursor:pointer;margin-top:.5rem;',
    'padding:.7rem 1.4rem;border-radius:6px;min-height:44px;border:1px solid var(--farbe-primaer);',
    'background:var(--farbe-primaer);color:var(--farbe-flaeche);}',
    'button:hover{background:var(--farbe-primaer-hover);',
    'border-color:var(--farbe-primaer-hover);}',
    'button:focus-visible{outline:3px solid var(--farbe-primaer);outline-offset:2px;}',
    // FUSS: klein und leise, aber vorhanden.
    '.sl-fehler{color:var(--farbe-gefahr);font-weight:600;}',
    'label{display:block;line-height:1.5;}input[type=checkbox]{width:1.1rem;height:1.1rem;margin-right:.4rem;}',
    '.sl-fuss{margin:1.25rem 0 0;font-size:.8125rem;',
    'color:var(--farbe-text-leise);}',
    '.sl-fuss a{color:var(--farbe-text-leise);}',
    '</style>',
    '</head>',
    '<body><div class="sl-huelle">',
    `<p class="sl-marke">${escapeHtml(mailBrand().name)}</p>`,
  ].join('\n');
}

/** Die Fusszeile mit den Rechtsverweisen. Fuer beide oeffentlichen Seiten. */
export function pagesFoot(): string {
  return [
    '<p class="sl-fuss">',
    legalLinks().map(
      (l) => `<a href="${escapeHtml(l.url)}">${escapeHtml(l.text)}</a>`,
    ).join(' &middot; '),
    '</p>',
    '</div></body></html>',
  ].join('\n');
}

/**
 * Baut eine Seite. `text` wird IMMER escaped — auf diesen Routen gibt es
 * keinen Fremdtext, der HTML sein dürfte.
 */
export function page(
  heading: string,
  text: string,
  /**
   * Ein Formular mit genau einem Knopf, das per POST auf `aktion` schickt.
   *
   * [A.13] Gebraucht für die Bestätigung einer Registrierung: Sie darf NICHT durch
   * einen GET zustande kommen. Mailscanner (Microsoft Safe Links, Proofpoint,
   * Mimecast) rufen Links in eingehender Post ungefragt ab; ein GET, der
   * schreibt, wird dann vom SCANNER ausgelöst und nicht von dem Menschen, dem
   * die Adresse gehört. Der Doppel-Opt-in belegte damit den Scanner — als
   * Nachweis nach Paragraf 7 UWG und Artikel 7 DSGVO wäre er wertlos.
   *
   * Ein POST löst kein Scanner aus. Der Knopf ist zugleich die ehrlichere
   * Oberfläche: Er fragt, statt zu vollenden.
   */
  form?: { action: string; button: string; checkboxes?: { name: string; label: string }[]; links?: { text: string; url: string }[]; error?: string },
): string {
  return [
    pagesHeader(heading),
    // EIN `<main>`, nicht zwei. Hier standen zwei — ein Abschreibfehler mit
    // zwei sichtbaren Folgen: `main` traegt Rahmen und Polsterung, also lag
    // ein Kasten im Kasten; und weil nur ein `</main>` folgte, blieb das
    // Element offen. Gemeldet am 07.09.2026 an der ausgerollten Fassung.
    '<main>',
    `<h1>${escapeHtml(heading)}</h1>`,
    ...text.split('\n\n').map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`),
    ...(form
      ? [
          `<form method="post" action="${escapeHtml(form.action)}">`,
          ...(form.error ? [`<p role="alert" class="sl-fehler">${escapeHtml(form.error)}</p>`] : []),
          ...(form.links && form.links.length > 0
            ? [`<p>Zum Nachlesen: ${form.links.map((link) => `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.text)}</a>`).join(' · ')}</p>`]
            : []),
          ...(form.checkboxes ?? []).map(
            (box) => `<p><label><input type="checkbox" name="${escapeHtml(box.name)}" value="ja" required> ${escapeHtml(box.label)}</label></p>`,
          ),
          `<button type="submit">${escapeHtml(form.button)}</button>`,
          '</form>',
        ]
      : []),
    '</main>',
    pagesFoot(),
  ].join('\n');
}
