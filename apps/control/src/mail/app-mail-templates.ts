import type { AppMailKind } from '.prisma/control-client';
import { BUTTON_URL, type MailLine } from './layout/sanitizer';

/**
 * Die Kundenmails je App: eingebauter Standardtext, erlaubte Platzhalter und Pflicht-Platzhalter je Art.
 *
 * Eine Vorlage ist reiner Text mit `{{platzhalter}}`. Eine Zeile `[[Beschriftung|{{link}}]]` wird in der HTML-Fassung
 * zum Knopf in der Akzentfarbe der App, im Textteil zu „Beschriftung: Adresse"; als Ziel sind nur `{{link}}` und
 * `{{adresse}}` (wo die Art ihn kennt) erlaubt, keine festen Adressen (R3: kein Abmelde-Knopf in Transaktionsmails).
 * Die Beschriftung darf höchstens `{{app}}` enthalten. Ausgeschriebene Adressen bleiben Text. Eingesetzt wird in EINEM Durchgang: ein eingesetzter Wert
 * (etwa ein Organisationsname mit `{{link}}` darin) wird nicht noch einmal ausgewertet. Systemlinks und Zugangsdaten
 * (`link`, `adresse`, `passwort`) setzt das System ein; die Vorlage bestimmt nur, wo sie stehen.
 */
export interface AppMailDefinition {
  /** Bezeichnung der Phase beziehungsweise des Anlasses für die Liste der Vorlagen. */
  label: string;
  subject: string;
  text: string;
  placeholders: readonly string[];
  /** Müssen in Betreff und Text zusammen vorkommen, sonst fehlt der Mail ihr Zweck (Link, Zugangsdaten, Enddatum). */
  required: readonly string[];
}

/** Platzhalter, die nie im Betreff stehen dürfen: der Betreff erscheint auf dem Sperrbildschirm und in Listen. */
export const SECRET_PLACEHOLDERS: readonly string[] = ['link', 'passwort'];

export const SUBJECT_MAX = 200;
export const TEXT_MAX = 10_000;

export const APP_MAIL: Record<AppMailKind, AppMailDefinition> = {
  confirmation: {
    label: 'Anfrage bestätigen',
    subject: 'Bitte bestätigt eure Anfrage',
    text:
      'Hallo,\n\nfür diese Adresse wurde {{anfrage}} angefragt. Bitte bestätigt kurz, dass die Anfrage von euch ' +
      'kommt:\n\n' +
      '[[Anfrage bestätigen|{{link}}]]\n\n' +
      'Der Link ist {{tage}} Tage gültig und lässt sich einmal verwenden. Danach geht es mit ein paar ' +
      'Angaben zu eurer Organisation weiter.\n\n' +
      'Wart ihr das nicht, müsst ihr nichts tun: Ohne euren Klick wird nichts eingerichtet.\n',
    placeholders: ['app', 'anfrage', 'link', 'tage'],
    required: ['link'],
  },
  demo: {
    label: 'Demo-Zugang',
    subject: 'Deine Demo-Zugangsdaten',
    text:
      'Hallo,\n\nschön, dass du {{app}} ausprobieren möchtest. Hier deine ' +
      'Zugangsdaten für die Demo:\n\n' +
      '  Adresse:    {{adresse}}\n  Nutzername: {{nutzername}}\n  Passwort:   {{passwort}}\n\n' +
      'Die Demo ist eine echte Instanz mit erfundenen Daten. Probier alles aus – ' +
      'alle Änderungen werden stündlich automatisch zurückgesetzt.\n\n' +
      '[[Zur Demo|{{adresse}}]]\n',
    placeholders: ['app', 'adresse', 'nutzername', 'passwort'],
    required: ['adresse', 'nutzername', 'passwort'],
  },
  intake: {
    label: 'Aufnahmelink',
    subject: 'Bitte ergänzt noch ein paar Angaben',
    text:
      'Hallo,\n\nschön, dass {{organisation}} bei der Testphase von ' +
      '{{app}} dabei ist. Damit wir eure Instanz einrichten und euch ' +
      'Rechnungen schicken können, brauchen wir noch ein paar Angaben.\n\n' +
      'Über diesen Link könnt ihr sie selbst eintragen — das dauert ein paar ' +
      'Minuten und ihr könnt zwischendurch abbrechen:\n\n' +
      '[[Angaben ergänzen|{{link}}]]\n\n' +
      'Der Link ist {{tage}} Tage gültig und lässt sich einmal ' +
      'ausfüllen. Wenn die Frist abläuft, schicken wir gern einen neuen.\n',
    placeholders: ['app', 'organisation', 'link', 'tage'],
    required: ['link'],
  },
  setup: {
    label: 'Einrichtungslink',
    subject: 'Eure Instanz ist bereit',
    text:
      'Hallo,\n\ndie {{app}}-Instanz für {{organisation}} ist bereit:\n\n' +
      '  {{adresse}}\n\n' +
      'Mit dem folgenden Link richtet ihr sie ein. Wer ihn öffnet, legt die ' +
      'ersten Personen an und bestimmt damit, wer die Instanz verwaltet — ' +
      'bitte gebt ihn deshalb nicht weiter:\n\n' +
      '[[Organisation einrichten|{{link}}]]\n\n' +
      'Die Einrichtung dauert etwa zehn Minuten und hat vier Schritte:\n\n' +
      '  1. Organisation — der Name, unter dem ihr in {{app}} erscheint.\n' +
      '  2. Hauptdomäne — Name, Ziel und Aufgaben eures ersten Kreises.\n' +
      '  3. Startpersonen — drei Personen mit Name und E-Mail-Adresse: eine ' +
      'für die Verwaltung (Admin), eine für die Moderation und eine ' +
      'teilhabende Person.\n' +
      '  4. Zusammenfassung — prüfen und abschließen.\n\n' +
      'Danach bekommen die drei Startpersonen je eine Einladung per E-Mail, ' +
      'mit der sie ihr eigenes Passwort festlegen. Der Link gilt, bis die ' +
      'Einrichtung abgeschlossen ist; danach ist er gesperrt, und angemeldet ' +
      'wird sich unter {{adresse}}.\n\n' +
      'Fragen? Antwortet einfach auf diese Mail.\n',
    placeholders: ['app', 'organisation', 'link', 'adresse'],
    required: ['link'],
  },
  trial_reminder: {
    label: 'Testphase: Erinnerung',
    subject: 'Eure Testphase von {{app}} endet {{frist}}',
    text:
      'Hallo,\n\ndie Testphase von {{app}} für {{organisation}} endet am {{ende}} ({{frist}}).\n\n' +
      'Danach geht es mit der Bezahlversion weiter: Eure Instanz sowie eure Daten und Einstellungen bleiben unverändert, ' +
      'ihr müsst nichts neu einrichten. Die Rechnung bekommt ihr gesondert per E-Mail.\n\n' +
      'Wenn ihr vorher etwas klären möchtet, etwa zum Preis oder zum Zahlungsrhythmus, antwortet einfach auf diese Mail.\n',
    placeholders: ['app', 'organisation', 'ende', 'frist'],
    required: [],
  },
  paused: {
    label: 'Pausiert',
    subject: '{{app}} ist pausiert: offene Rechnung',
    text:
      'Hallo,\n\n{{app}} für {{organisation}} ist pausiert, weil eine Rechnung seit mehr als 14 Tagen überfällig ist ' +
      'und trotz Erinnerung offen blieb.\n\n' +
      'Eure Daten und Einstellungen bleiben unverändert erhalten. Sobald die Zahlung bei uns vermerkt ist, läuft ' +
      'die App automatisch wieder.\n\n' +
      'Wenn ihr bereits gezahlt habt oder etwas klären möchtet, antwortet einfach auf diese Mail.\n',
    placeholders: ['app', 'organisation'],
    required: [],
  },
  rejection: {
    label: 'Absage der Buchung',
    subject: 'Zu eurer Buchung',
    text:
      'Hallo,\n\nleider können wir die Buchung von {{app}} für {{organisation}} nicht annehmen. ' +
      'Es wurde nichts eingerichtet und nichts berechnet.\n\n' +
      'Wenn ihr Fragen dazu habt, antwortet einfach auf diese Nachricht.\n',
    placeholders: ['app', 'organisation'],
    required: [],
  },
  trial_extended: {
    label: 'Testphase: verlängert',
    subject: 'Testphase verlängert bis {{ende}}',
    text:
      'Hallo,\n\ndie Testphase von {{app}} für {{organisation}} wurde verlängert und endet jetzt am {{ende}}.\n\n' +
      'Eure Instanz sowie eure Daten und Einstellungen bleiben unverändert. ' +
      'Wenn ihr Fragen habt, antwortet einfach auf diese Mail.\n',
    placeholders: ['app', 'organisation', 'ende'],
    required: ['ende'],
  },
};

export const APP_MAIL_KINDS = Object.keys(APP_MAIL) as AppMailKind[];

export function isAppMailKind(value: string): value is AppMailKind {
  return Object.prototype.hasOwnProperty.call(APP_MAIL, value);
}

/** Steuerzeichen (C0, DEL, C1) und Richtungszeichen (Bidi), die in Mails nichts zu suchen haben und Anzeige oder Kopfzeilen verfälschen. */
const BIDI = '\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069';
const SUBJECT_UNSAFE = new RegExp(`[\\u0000-\\u001F\\u007F-\\u009F${BIDI}]`, 'g');
/** Im Text sind Zeilenumbruch und Tabulator erlaubt. */
const TEXT_UNSAFE = new RegExp(`[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F${BIDI}]`, 'g');

/**
 * Eine ganze Zeile `[[Beschriftung|Ziel]]`. `checkAppMail` prüft die Vorlage (Ziel nur `{{link}}`/`{{adresse}}`);
 * nach dem Einsetzen prüft `BUTTON_LINE` (sanitizer.ts) das aufgelöste Ziel (`http(s)`). Fällt eine Zeile dort durch,
 * erscheint sie als Text „Beschriftung: Adresse", nie als rohe `[[…]]`-Zeile.
 */
const BUTTON_TEMPLATE = /^\[\[([^[\]|\r\n]{1,80})\|([^[\]|\r\n]+)\]\]$/;
const BUTTON_TARGET_PLACEHOLDERS = ['link', 'adresse'];
/**
 * Kundenmails sind Transaktionsmails (R3): kein Abmelde-Knopf. Die eigentliche Sicherung ist das ZIEL (nur `{{link}}`
 * und `{{adresse}}`, also nie eine Abmeldeadresse); die Wortliste hier ist nur ein zweiter Riegel gegen irreführende
 * Beschriftungen. Umschreibungen („Abo beenden", „Opt-out") fängt sie mit Absicht nicht: Ein Wortfilter lässt sich
 * immer umgehen, deshalb verlassen wir uns auf das Ziel.
 */
const BUTTON_LABEL_FORBIDDEN = /abmeld|abbestell|austrag|unsubscribe/i;

/** Einordnung nach dem VORLAGENTEXT: Zahl und Punkt bzw. Label und Doppelpunkt müssen in der Vorlage selbst stehen, nicht in einem Platzhalter. */
const NUMBERED_TEMPLATE = /^\s*\d+\.\s/;
const CREDENTIAL_TEMPLATE = /^ {2,}[A-Za-zÄÖÜäöüß]+:\s+\S/;

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

function used(source: string): string[] {
  return [...source.matchAll(PLACEHOLDER)].map((m) => m[1]!);
}

/** Erlaubt im Betreff: alle Platzhalter der Art außer Link und Passwort. */
export function subjectPlaceholders(kind: AppMailKind): string[] {
  return APP_MAIL[kind].placeholders.filter((p) => !SECRET_PLACEHOLDERS.includes(p));
}

/** Jede Zeile, die mit `[[` beginnt oder `]]` endet, muss ein gültiger Knopf sein; `[[` mitten im Text ist nicht erlaubt. */
function checkButtons(definition: AppMailDefinition, text: string): string | null {
  for (const row of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = row.trim();
    if (!line.includes('[[') && !line.includes(']]')) continue;
    const hit = BUTTON_TEMPLATE.exec(line);
    const target = hit?.[2]!.trim() ?? '';
    const placeholder = /^\{\{([^{}]*)\}\}$/.exec(target)?.[1];
    const label = hit?.[1] ?? '';
    const ok =
      hit !== null &&
      placeholder !== undefined &&
      BUTTON_TARGET_PLACEHOLDERS.includes(placeholder) &&
      definition.placeholders.includes(placeholder) &&
      label.trim() !== '' &&
      !BUTTON_LABEL_FORBIDDEN.test(label) &&
      used(label).every((p) => p === 'app');
    if (!ok) {
      return (
        'Ungültige Knopfzeile. Erlaubt ist eine ganze Zeile [[Beschriftung|Ziel]]; das Ziel ist ' +
        `${definition.placeholders.filter((p) => BUTTON_TARGET_PLACEHOLDERS.includes(p)).map((p) => `{{${p}}}`).join(' oder ')}, ` +
        'die Beschriftung enthält höchstens {{app}} und nichts mit Abmeld-/Unsubscribe-Wörtern.'
      );
    }
  }
  return null;
}

/** Prüft eine angepasste Vorlage; liefert die Meldung für die Nutzerin oder `null`. */
export function checkAppMail(kind: AppMailKind, subject: string, text: string): string | null {
  const definition = APP_MAIL[kind];
  if (subject.trim() === '') return 'Bitte einen Betreff angeben.';
  if (/[\r\n\u2028\u2029]/.test(subject)) return 'Der Betreff darf keinen Zeilenumbruch enthalten.';
  if (new RegExp(SUBJECT_UNSAFE.source).test(subject)) return 'Der Betreff enthält unzulässige Steuer- oder Richtungszeichen.';
  if (subject.length > SUBJECT_MAX) return `Der Betreff darf höchstens ${SUBJECT_MAX} Zeichen lang sein.`;
  if (text.trim() === '') return 'Bitte einen Text angeben.';
  if (new RegExp(TEXT_UNSAFE.source).test(text)) return 'Der Text enthält unzulässige Steuer- oder Richtungszeichen.';
  if (text.length > TEXT_MAX) return `Der Text darf höchstens ${TEXT_MAX} Zeichen lang sein.`;
  const buttonError = checkButtons(definition, text);
  if (buttonError !== null) return buttonError;
  const inSubject = used(subject);
  const forbiddenInSubject = inSubject.filter((p) => SECRET_PLACEHOLDERS.includes(p) && definition.placeholders.includes(p));
  if (forbiddenInSubject.length > 0) {
    return `Im Betreff darf ${forbiddenInSubject.map((p) => `{{${p}}}`).join(', ')} nicht stehen.`;
  }
  const unknown = [...new Set([...inSubject, ...used(text)])].filter((p) => !definition.placeholders.includes(p));
  if (unknown.length > 0) {
    return (
      `Unbekannter Platzhalter: ${unknown.map((p) => `{{${p}}}`).join(', ')}. ` +
      `Erlaubt sind ${definition.placeholders.map((p) => `{{${p}}}`).join(', ')}.`
    );
  }
  const present = new Set([...inSubject, ...used(text)]);
  const missing = definition.required.filter((p) => !present.has(p));
  if (missing.length > 0) {
    return `In der Mail muss ${missing.map((p) => `{{${p}}}`).join(', ')} stehen, sonst fehlt ihr Inhalt.`;
  }
  return null;
}

/**
 * Setzt die Werte ein, in einem Durchgang und ohne erneute Auswertung. Im Betreff werden Zeilenumbrüche der
 * eingesetzten Werte zu Leerzeichen (Header-Injektion über einen Organisationsnamen).
 *
 * Die Struktur des Textes (Knopf, Zugangsdaten-Kasten, Hängeeinzug) wird aus der VORLAGE bestimmt, Zeile für Zeile,
 * bevor ein Wert eingesetzt wird; `lines` trägt diese Einordnung zum HTML. Werte sind einzeilig und ändern die
 * Einordnung nie, sie können einen Knopf höchstens zu Text herabstufen (leere Beschriftung, Beschriftung über 80 Zeichen) und nie zu
 * einem Knopf heraufstufen. Eine Knopfzeile, deren Ziel nach dem Einsetzen keine `http(s)`-Adresse ist, bleibt Text
 * „Beschriftung: Ziel". Klammern in Werten bleiben unverändert: nichts parst den fertigen Text noch einmal, und Passwörter
 * und Adressen dürfen Klammern enthalten.
 */
export function renderAppMail(
  template: { subject: string; text: string },
  values: Record<string, string>,
): { subject: string; text: string; lines: MailLine[] } {
  const fill = (source: string, clean: (value: string) => string): string =>
    source.replace(PLACEHOLDER, (whole, name: string) =>
      Object.prototype.hasOwnProperty.call(values, name) ? clean(values[name]!) : whole,
    );
  const oneLine = (v: string): string => v.replace(TEXT_UNSAFE, '').replace(/[\r\n\t\u2028\u2029]+/g, ' ').trim();
  const lines = template.text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((row): MailLine => {
      const button = BUTTON_TEMPLATE.exec(row.trim());
      if (button) {
        const label = fill(button[1]!, oneLine).trim();
        const url = fill(button[2]!, oneLine).trim();
        const text = `${label}: ${url}`;
        return label !== '' && label.length <= 80 && BUTTON_URL.test(url) ? { kind: 'button', text, label, url } : { kind: 'text', text };
      }
      const kind = NUMBERED_TEMPLATE.test(row) ? 'numbered' : CREDENTIAL_TEMPLATE.test(row) ? 'credential' : 'text';
      return { kind, text: fill(row, oneLine) };
    });
  return {
    subject: fill(template.subject, (v) => v.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(SUBJECT_UNSAFE, '')).replace(
      /[\r\n\u2028\u2029]+/g,
      ' ',
    ),
    text: lines.map((l) => l.text).join('\n'),
    lines,
  };
}
