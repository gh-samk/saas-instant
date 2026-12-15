import { readFileSync } from 'fs';
import { join } from 'path';
import { houseDetails, houseLinks } from './provider';
import { setTestBrand } from './test-brand';
import { MAIL_COLOR_VALUES, MAIL_FONT, MAIL_TOKENS } from './brand';
import { transactionalLayout } from './layout';
import { htmlFromText, sanitize, textFrom } from './sanitizer';

beforeAll(() => setTestBrand());

function body(text = 'Hallo,\n\nhier steht die Nachricht.') {
  return { subject: 'Ein Betreff', html: htmlFromText(text), text };
}

describe('Jede Mail hat beide Teile', () => {
  it('liefert im Transaktionskanal HTML und Text', () => {
    const mail = transactionalLayout(body());
    expect(mail.html).toMatch(/^<!doctype html>/);
    expect(mail.html.trimEnd()).toMatch(/<\/html>$/);
    // `startsWith` statt `toBe`: Seit [A.33] endet JEDER Textteil mit der
    // Anbieterkennung. Der Rumpf steht unveraendert davor.
    expect(mail.text.startsWith('Hallo,\n\nhier steht die Nachricht.')).toBe(
      true,
    );
  });

  it('trägt den Rumpf in beiden Teilen inhaltlich gleich', () => {
    const mail = transactionalLayout(body('Erster Absatz.\n\nZweiter Absatz.'));
    expect(mail.text).toContain('Erster Absatz.');
    expect(mail.text).toContain('Zweiter Absatz.');
    expect(textFrom(mail.html)).toContain('Erster Absatz.');
    expect(textFrom(mail.html)).toContain('Zweiter Absatz.');
  });

  it('setzt einen Vorschautext aus dem TEXTTEIL, nicht aus dem HTML', () => {
    const mail = transactionalLayout(body('Der erste Satz zählt.\n\nDer Rest.'));
    expect(mail.html).toContain('Der erste Satz zählt.');
    // Aus dem HTML abgeleitet stünde hier ein Tag-Rest.
    expect(mail.html).not.toMatch(/display:none[^>]*>[^<]*&lt;p&gt;/);
  });

  it('kürzt einen langen Vorschautext am Wortende', () => {
    const lang = `${'Wort '.repeat(60)}Ende.`;
    const mail = transactionalLayout(body(lang));
    const preview = /opacity:0;[^>]*>([^<]*)</.exec(mail.html)?.[1] ?? '';
    expect(preview.length).toBeLessThanOrEqual(95);
    expect(preview).toMatch(/…$/);
    expect(preview).not.toMatch(/Wor…$/);
  });

  it('nimmt einen ausdrücklich gesetzten Vorschautext', () => {
    const mail = transactionalLayout({ ...body(), preheader: 'Dein Code.' });
    expect(mail.html).toContain('Dein Code.');
  });

  it('escaped den Betreff im Titel', () => {
    const mail = transactionalLayout({ ...body(), subject: '<script>x</script>' });
    expect(mail.html).toContain('<title>&lt;script&gt;x&lt;/script&gt;</title>');
    expect(mail.html).not.toContain('<script>x</script>');
  });
});

describe('Die Kanäle unterscheiden sich genau an der Fusszeile', () => {
  it('gibt einer Transaktionsmail KEINEN Abmeldelink', () => {
    const mail = transactionalLayout(body());
    expect(mail.html.toLowerCase()).not.toContain('abmelde');
    expect(mail.text.toLowerCase()).not.toContain('abmelde');
    expect(mail.html.toLowerCase()).not.toContain('unsubscribe');
  });

  /**
   * =======================================================================
   * VON DER VERBOTSLISTE ZUR ERLAUBNISLISTE [A.33]
   * =======================================================================
   *
   * Hier stand `expect(mail.html).not.toMatch(/<a\s/i)` — kein einziger
   * Verweis in einer Transaktionsmail. Gemeint war „kein ABMELDELINK";
   * solange der Abmeldelink der einzig denkbare Verweis war, waren beide
   * Sätze deckungsgleich, und das Verbot war die billigere Formulierung.
   *
   * Mit der Anbieterkennung sind sie es nicht mehr. Die eigentliche Regel
   * prüft der Test darüber (`not.toContain('abmelde')`), und dieser hier
   * sagt jetzt positiv, was erlaubt ist. Das ist strenger, nicht lockerer:
   * `not.toMatch(/<a\s/)` liess jede Zukunft ohne Verweis durch; eine
   * Mengengleichheit lässt genau diese drei durch. Ein eingeschmuggeltes
   * `example.com/spende?utm_source=mail` fällt jetzt auf.
   */
  it('trägt in einer Transaktionsmail genau die Verweise des Hauses', () => {
    const mail = transactionalLayout(body());
    const targets = [...mail.html.matchAll(/<a\s[^>]*href="([^"]*)"/g)].map(
      (hit) => hit[1] ?? '',
    );
    expect(targets.sort()).toEqual(houseLinks().map((l) => l.url).sort());
  });

  /**
   * =======================================================================
   * DIESER TEST STAND FRÜHER AUF DEM KOPF [A.33]
   * =======================================================================
   *
   * Er hiess „gibt einer Transaktionsmail KEINE Anbieterkennung" und
   * begründete das mit: „der Auftrag nennt sie ausdrücklich als Zusatz des
   * WERBLICHEN Kanals". Das ist ein Argument aus einem früheren Auftrag,
   * nicht aus der Sache.
   *
   * Sachlich zeigt es in die andere Richtung: Eine Rechnung, eine
   * Zahlungserinnerung und eine Auftragsbestätigung sind Geschäftsbriefe.
   * § 5 DDG verlangt eine leicht erkennbare Anbieterkennzeichnung, § 125a
   * i. V. m. § 177a HGB die Register- und Vertretungsangaben. Dass
   * ausgerechnet die Rundmail sie trug und die Rechnung nicht, war die
   * Umkehrung dessen, worauf es ankommt — ein Mangel, kein Schutz.
   *
   * Was der alte Test WIRKLICH hielt — „der werbliche Zusatz sickert nicht
   * in den Transaktionskanal" — tragen jetzt `not.toContain('abmelde')` und
   * die Erlaubnisliste der Verweise, und zwar genauer.
   */
  it('trägt die Anbieterkennung in JEDER Mail, auch im Transaktionskanal', () => {
    const mail = transactionalLayout(body());
    for (const row of houseDetails()) {
      expect(mail.text).toContain(row);
    }
    // Im HTML mit escapetem „&" aus dem Firmennamen.
    expect(mail.html).toContain('Beispiel GmbH, Musterweg 1');
  });

  it('nennt jede Zeile der Anbieterkennung GENAU EINMAL', () => {
    const mail = transactionalLayout(body());
    for (const row of houseDetails()) {
      expect(mail.text.split(row)).toHaveLength(2);
    }
  });

  it('hat für den Transaktionskanal überhaupt keinen Fusszeilen-Parameter', () => {
    // Die Zusicherung steht im Typ und damit im Quelltext: `transaktionsRahmen`
    // nimmt genau ein Argument. Gäbe es ein zweites, liesse sich ein
    // Abmeldelink hineinreichen — und R3 wäre wieder eine Verabredung.
    expect(transactionalLayout).toHaveLength(1);
  });

});

describe('Der Rahmen lässt aus dem Rumpf nichts durchschlagen', () => {
  it('nimmt nur den gesäuberten Rumpf auf', () => {
    const malicious = sanitize('<script>alert(1)</script><p onclick="x">Text</p>');
    const mail = transactionalLayout({
      subject: 'Test',
      html: malicious,
      text: textFrom(malicious),
    });
    expect(mail.html).not.toContain('alert(1)');
    expect(mail.html).not.toMatch(/onclick/i);
  });

  it('bleibt ein gültiges Dokument, auch wenn der Rumpf leer ist', () => {
    const mail = transactionalLayout({ subject: 'Test', html: '', text: '' });
    expect(mail.html).toContain('<body');
    expect(mail.html.trimEnd()).toMatch(/<\/html>$/);
    // Auch ohne Rumpf bleibt die Anbieterkennung — sie ist keine Zugabe zum
    // Inhalt, sondern eine Angabe ueber den Absender.
    expect(mail.text.trim().startsWith(houseDetails()[0]!)).toBe(true);
  });

  it('enthält weder Bild noch Skript noch fremde Ressource', () => {
    const mail = transactionalLayout(body());
    expect(mail.html).not.toMatch(/<img/i);
    expect(mail.html).not.toMatch(/<script/i);
    expect(mail.html).not.toMatch(/<link/i);
    expect(mail.html).not.toMatch(/@font-face/i);
    expect(mail.html).not.toMatch(/background-image/i);
    // Die VOLLSTAENDIGE Menge der Adressen im Dokument — die vier des Hauses, sonst nichts. Weiterhin eine Mengengleichheit
    // und kein `toContain`: Eine vierte Adresse faellt auf.
    const urls = mail.html.match(/https?:\/\/[^"'\s<]+/g) ?? [];
    expect(urls.sort()).toEqual(houseLinks().map((l) => l.url).sort());
  });

  /**
   * =======================================================================
   * EINE UNBRECHBARE ADRESSE SPRENGT DIE KARTE NICHT MEHR [A.32]
   * =======================================================================
   *
   * Gemessen an der echten Bestätigungsmail: Der Link des Double-Opt-in ist
   * 105 Zeichen ohne ein einziges Leerzeichen. `max-width:600px` auf einem
   * `<table>` ist keine harte Grenze — eine Tabelle rechnet ihre
   * Mindestbreite aus dem längsten unbrechbaren Inhalt und wächst darüber
   * hinaus. Die Bestätigungsmail war deshalb sichtbar breiter als jede
   * andere; im Postfach nebeneinander fiel es sofort auf.
   *
   * Geprüft wird beides zusammen, weil keines allein reicht: die feste
   * Spaltenberechnung an der Tabelle und die Umbrucherlaubnis in den Zellen,
   * die Text tragen. Die Kopfzelle braucht sie nicht — dort steht nur die
   * Wortmarke.
   */
  it('bricht eine unbrechbare Adresse, statt die Karte zu sprengen', () => {
    const link = `https://verwaltung.example.com/api/consent/confirmation/${'a'.repeat(60)}`;
    const text = `Hier entlang:\n\n    ${link}\n`;
    const mail = transactionalLayout({ subject: 'Test', html: htmlFromText(text), text });

    expect(mail.html).toContain('table-layout:fixed');

    // Rumpf- und Fusszeilenzelle tragen beide Regeln; die Kopfzelle nicht.
    const cells = [...mail.html.matchAll(/<td[^>]*style="([^"]*)"/g)].map(
      (hit) => hit[1] ?? '',
    );
    const withWrap = cells.filter((style) =>
      /word-break:break-word/.test(style) && /overflow-wrap:anywhere/.test(style),
    );
    // Fuenf Zellen: die aeussere Huelle mit dem Aussenabstand, der Kopf
    // (aeussere und innere Zelle mit der Wortmarke), der Rumpf und die Fusszeile.
    // Umbrechen duerfen die beiden, die Text tragen.
    expect(cells).toHaveLength(5);
    expect(withWrap).toHaveLength(2);
  });

  it('trägt keine Spur einer Öffnungs- oder Klickmessung', () => {
    const mail = transactionalLayout(body());
    for (const pattern of [/utm_/i, /pixel/i, /\/open\b/i, /track/i, /redirect/i]) {
      expect(mail.html).not.toMatch(pattern);
      expect(mail.text).not.toMatch(pattern);
    }
  });
});

/**
 * ===========================================================================
 * DIE MARKE LÄUFT NICHT AUSEINANDER
 * ===========================================================================
 *
 * Dasselbe Testmuster wie in `../../common/pages.spec.ts` — und aus
 * demselben Anlass: Dort stand die Fläche als `#f7f7f5` statt `#f6f7f5`, aus
 * dem Gedächtnis nachgebaut, ein Zeichen daneben, monatelang unbemerkt. Der
 * Test liest die echte Token-Datei und hält jeden Wert dagegen.
 */
describe('Der Rahmen benutzt die Farben des Projekts', () => {
  const TOKENS_CSS = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages',
    'ui',
    'src',
    'tokens.css',
  );

  function fromTokens(name: string): string {
    const content = readFileSync(TOKENS_CSS, 'utf8');
    const hit = new RegExp(`--${name}:\\s*([^;]+);`).exec(content);
    if (!hit) throw new Error(`Token --${name} steht nicht in tokens.css.`);
    return hit[1]!.trim();
  }

  it('findet die Token-Datei überhaupt (sonst prüft der Test nichts)', () => {
    expect(readFileSync(TOKENS_CSS, 'utf8').length).toBeGreaterThan(200);
  });

  it.each([
    ['farbe-flaeche', MAIL_TOKENS.surface],
    ['farbe-flaeche-2', MAIL_TOKENS.surface2],
    ['farbe-text', MAIL_TOKENS.text],
    ['farbe-text-leise', MAIL_TOKENS.textMuted],
    ['farbe-rahmen', MAIL_TOKENS.layout],
    ['farbe-primaer', MAIL_TOKENS.primary],
  ])('stimmt bei --%s mit dem Projekt überein', (name, transcript) => {
    expect(transcript).toBe(fromTokens(name));
  });

  it('benutzt im erzeugten Dokument AUSSCHLIESSLICH diese Werte', () => {
    // Schärfer als die Prüfung in `seiten.spec.ts`: E-Mail-HTML braucht die
    // Farben inline an jedem Element, eine `:root`-Deklaration käme nicht an.
    // Also darf kein einziger Hex-Wert im Dokument stehen, der nicht aus der
    // Abschrift stammt — ein „schnell mal" eingefügtes Grau fällt sofort auf.
    const mail = transactionalLayout(body());
    const found = new Set(
      (mail.html.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).map((value) =>
        value.toLowerCase(),
      ),
    );
    expect([...found].sort()).toEqual([...MAIL_COLOR_VALUES].sort());
    expect(mail.html).not.toMatch(/rgba?\(/i);
  });

  it('benutzt eine Schrift, die kein Postfach nachladen muss', () => {
    const mail = transactionalLayout(body());
    expect(mail.html).toContain(MAIL_FONT);
    // Die Webfonts der Anwendung kommen in einer Mail nie an.
    expect(mail.html).not.toContain('Hanken Grotesk');
    expect(mail.html).not.toMatch(/Source\sSerif/);
  });
});
