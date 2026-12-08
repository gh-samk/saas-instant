import { afterEach, describe, expect, it } from 'vitest';
import {
  MAIL_BRAND_DEFAULT,
  MAIL_FONT,
  escapeMailText,
  houseFooter,
  mailButton,
  mailDocument,
  mailText,
  mailBrand,
  preheaderFrom,
  setMailBrand,
} from './mail-layout';

const PARTS = { titleHtml: 'Betreff', previewHtml: 'Vorschau', bodyHtml: '<p>Rumpf</p>' };

const HOUSE_DETAILS = ['Beispiel GmbH, Musterweg 1, 12345 Musterstadt', 'USt-IdNr. DE000000000'];
const HOUSE_LINKS = [
  { text: 'example.com', url: 'https://example.com' },
  { text: 'Impressum', url: 'https://example.com/impressum' },
];

function applyBrand(): void {
  setMailBrand({
    name: 'Beispielprodukt',
    details: HOUSE_DETAILS,
    url: 'https://example.com',
    links: HOUSE_LINKS,
  });
}

afterEach(() => setMailBrand(MAIL_BRAND_DEFAULT));

describe('Der gemeinsame Mailrahmen', () => {
  it('ist ohne Konfiguration neutral: Wortmarke SAAS Verwaltung, keine Anbieterzeilen', () => {
    expect(mailBrand()).toEqual(MAIL_BRAND_DEFAULT);
    const html = mailDocument(PARTS);
    expect(html).toMatch(/>SAAS Verwaltung<\/p>/);
    expect(houseFooter().text).toBe('');
    expect(mailText('Rumpf')).toBe('Rumpf');
  });

  it('trägt im Kopf die konfigurierte Wortmarke in Systemschrift (serifenlos)', () => {
    applyBrand();
    const html = mailDocument(PARTS);
    expect(html).toContain(`font-family:${MAIL_FONT};font-size:20px`);
    expect(html).not.toContain('Georgia');
    expect(html).toMatch(/>Beispielprodukt<\/p>/);
    // Kopf VOR Rumpf.
    expect(html.indexOf('>Beispielprodukt</p>')).toBeLessThan(html.indexOf('<p>Rumpf</p>'));
  });

  it('escaped den Markennamen', () => {
    setMailBrand({ ...MAIL_BRAND_DEFAULT, name: 'A <b> & B' });
    expect(mailDocument(PARTS)).toContain('>A &lt;b&gt; &amp; B</p>');
  });

  it('setzt die Anbieterkennung immer ein — jede Zeile und alle Verweise', () => {
    applyBrand();
    const html = mailDocument(PARTS);
    for (const line of HOUSE_DETAILS) expect(html).toContain(escapeMailText(line));
    for (const l of HOUSE_LINKS) expect(html).toContain(`href="${l.url}"`);
    expect(html).toContain(houseFooter().html);
  });

  it('stellt einen Zusatz ÜBER die Hausangaben, in HTML und Text', () => {
    applyBrand();
    const html = mailDocument({ ...PARTS, extraFooterHtml: '<p>ZUSATZ</p>' });
    expect(html.indexOf('ZUSATZ')).toBeLessThan(html.indexOf(escapeMailText(HOUSE_DETAILS[0])));

    const text = mailText('Rumpf', 'ZUSATZ');
    expect(text.indexOf('ZUSATZ')).toBeLessThan(text.indexOf(HOUSE_DETAILS[0]));
  });

  it('hängt die Hausangaben an den Textteil — mit ausgeschriebenen Adressen', () => {
    applyBrand();
    const text = mailText('Hallo,\n\nRumpf.\n\n\n');
    expect(text.startsWith('Hallo,\n\nRumpf.\n\n')).toBe(true);
    for (const line of HOUSE_DETAILS) expect(text).toContain(line);
    for (const l of HOUSE_LINKS) expect(text).toContain(l.url);
  });

  it('escaped Titel und Vorschau nicht selbst — das tut der Aufrufer', () => {
    expect(mailDocument({ ...PARTS, titleHtml: 'A &amp; B' })).toContain('<title>A &amp; B</title>');
  });

  it('kürzt den Vorschautext am letzten ganzen Wort', () => {
    const long = 'wort '.repeat(40);
    const short = preheaderFrom(long);
    expect(short.endsWith('…')).toBe(true);
    expect(short.length).toBeLessThanOrEqual(91);
    expect(preheaderFrom('  kurz   und\nknapp ')).toBe('kurz und knapp');
  });
});

describe('Der Mailrahmen mit der Marke einer App', () => {
  const APP = {
    name: 'App <1>',
    details: ['App-Anbieter & Co'],
    url: null,
    links: [{ text: 'Impressum', url: 'https://app.example/impressum/' }],
    accent: '#2d5366',
    iconUrl: 'https://v.example/icon.png?a=1&b="2"',
  };

  it('setzt Akzentfarbe, Icon, Namen und die Fusszeile der App statt der des Hauses', () => {
    applyBrand();
    const html = mailDocument({ ...PARTS, brand: APP });
    expect(html).toContain('color:#2d5366;');
    expect(html).toContain('<img src="https://v.example/icon.png?a=1&amp;b=&quot;2&quot;"');
    expect(html).toContain('>App &lt;1&gt;</p>');
    expect(html).toContain('App-Anbieter&nbsp;&amp;&nbsp;Co');
    expect(html).toContain('href="https://app.example/impressum/"');
    expect(html).not.toContain('Beispiel GmbH');
    expect(mailText('Rumpf', undefined, APP)).toBe('Rumpf\n\nApp-Anbieter & Co\n\nhttps://app.example/impressum/');
  });

  it('lässt die Mail ohne App-Marke unverändert im Rahmen des Hauses', () => {
    applyBrand();
    const html = mailDocument(PARTS);
    expect(html).not.toContain('<img');
    expect(html).toContain('Beispiel GmbH');
    expect(html).toContain('color:#0369a1;');
  });

  it('übernimmt die Marke beim Setzen samt Farbe und Icon', () => {
    setMailBrand(APP);
    expect(mailBrand()).toMatchObject({ accent: '#2d5366', iconUrl: APP.iconUrl });
  });
});

describe('Kopf und Handlungsknopf', () => {
  it('setzt Icon und Name in einen eigenen Kasten oben, mit Trennlinie darunter und Abstand zum Rumpf', () => {
    applyBrand();
    const html = mailDocument({ ...PARTS, brand: { ...MAIL_BRAND_DEFAULT, name: 'Alpha', iconUrl: 'https://v.example/i.png' } });
    const line = html.indexOf('border-bottom:1px solid #e2e8f0');
    const body = html.indexOf('<p>Rumpf</p>');
    // Die Zelle mit der Linie umschliesst das Icon, und der Rumpf steht darunter.
    expect(html.indexOf('<img', line)).toBeGreaterThan(line);
    expect(html.indexOf('</td>', html.indexOf('<img', line))).toBeLessThan(body);
    // Abstand zwischen Linie und Text, und der Kopf liegt auf weissem Grund (keine Farbfläche).
    expect(html).toContain('padding:28px 32px;');
    expect(html).not.toMatch(/<td[^>]*bgcolor="#0369a1"/);
  });

  it('baut einen Knopf in Akzentfarbe: weisser Text, mindestens 44 px, escaped', () => {
    const html = mailButton('Anfrage "bestätigen" <b>', 'https://x.example/a?b=1&c="2"', '#2d5366');
    expect(html).toContain('bgcolor="#2d5366"');
    expect(html).toContain('background-color:#2d5366');
    expect(html).toContain('color:#ffffff');
    expect(html).toContain('height="44"');
    expect(html).toContain('padding:12px 24px');
    expect(html).toContain('line-height:20px');
    expect(html).toContain('href="https://x.example/a?b=1&amp;c=&quot;2&quot;"');
    expect(html).toContain('>Anfrage &quot;bestätigen&quot; &lt;b&gt;</a>');
    expect(html).not.toContain('<b>');
  });

  it('nimmt ohne Farbe die Primärfarbe des Hauses', () => {
    expect(mailButton('Weiter', 'https://x.example')).toContain('bgcolor="#0369a1"');
  });
});

describe('Farbe, Fusszeile, Outlook', () => {
  it('lässt nur #rrggbb in ein style-Attribut: Button und Kopf fallen sonst auf die Hausfarbe', () => {
    const evil = '#fff;background:url(x)';
    expect(mailButton('Los', 'https://x.example', evil)).not.toContain('url(x)');
    expect(mailButton('Los', 'https://x.example', evil)).toContain('bgcolor="#0369a1"');
    applyBrand();
    const html = mailDocument({ ...PARTS, brand: { ...MAIL_BRAND_DEFAULT, name: 'A', accent: evil } });
    expect(html).not.toContain('url(x)');
    expect(html).toContain('color:#0369a1;');
  });

  it('setzt die Fusszeile in 13 px, die Linkzeile mit 6 px Polster, e. V. und den Anbieternamen ohne Umbruch', () => {
    setMailBrand({
      name: 'X',
      details: ['Grüne Horizonte e. V. · Weg 1 · 12345 Ort'],
      url: null,
      links: [{ text: 'Impressum', url: 'https://x.example/i' }],
    });
    const html = mailDocument(PARTS);
    expect(html).toContain('Grüne&nbsp;Horizonte&nbsp;e.&nbsp;V. · Weg 1 · 12345 Ort');
    expect(html).toContain('padding:6px 0;font-size:13px');
    expect(houseFooter().text).toContain('Grüne Horizonte e. V. · Weg 1');
  });

  it('gibt Outlook eine feste Breite von 600 per Bedingungskommentar', () => {
    const html = mailDocument(PARTS);
    expect(html).toContain('<!--[if mso]><table role="presentation" width="600"');
    expect(html).toContain('<!--[if mso]></td></tr></table><![endif]-->');
  });
});
