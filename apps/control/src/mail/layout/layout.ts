import { mailDocument, mailText, preheaderFrom, type MailBrand } from '@saas-instant/shared';
import { escapeContent } from './sanitizer';

/**
 * Der MAILRAHMEN — Kopf, Rumpf, Fusszeile, für jede Mail der Verwaltung derselbe.
 *
 * Jede Mail geht mit ZWEI Teilen hinaus: einem HTML-Teil und einem Textteil (`multipart/alternative`). Viele
 * Spamfilter lesen den Textteil zuerst, manche Programme zeigen nur ihn, und eine reine HTML-Mail ist ein
 * Zustellungsrisiko.
 *
 * Es gibt keinen Abmeldelink und keinen Parameter für einen: Die Verwaltung schickt nur Mails zu einem Vorgang oder
 * zum Dienst (Anmeldecode, Rechnung, Einrichtung, Mitteilung je App), keine Werbung. Auch kein Zählpixel, kein
 * umgeleiteter Link und keine Öffnungsmessung. Die einzige Ausnahme für ein Bild ist das PNG-Icon einer App im Kopf
 * (`brand.iconUrl`): für alle Empfänger dieselbe Adresse ohne Kennung. Verweise kennt eine Mail nur in den
 * Rechtslinks der Fußzeile (`brand.links`, aus dem Manifest) und in den Knöpfen aus festem Text oder Vorlagenzeilen.
 */

/** Der Rumpf einer Mail, in beiden Fassungen. */
export interface Body {
  /** Der Betreff. Steht im `<title>`; sichtbar im Dokument steht er nicht, damit er nicht doppelt erscheint. */
  subject: string;
  /** Der Rumpf als HTML-Fragment. MUSS bereits gesäubert sein — der Rahmen säubert nicht selbst. */
  html: string;
  /** Derselbe Rumpf als reiner Text. */
  text: string;
  /** Der Vorschautext neben dem Betreff; fehlt er, wird er aus dem TEXTTEIL abgeleitet, nie aus dem HTML. */
  preheader?: string;
  /** Die Marke einer App (Kopf, Icon, Fusszeile); ohne sie trägt die Mail die Marke des Hauses. */
  brand?: MailBrand;
}

/** Eine fertige Mail in beiden Fassungen. */
export interface FramedMail {
  html: string;
  text: string;
}

/**
 * Setzt das Dokument zusammen. Die Hausangaben (Anbieterkennung) setzt der gemeinsame Rahmen
 * (`@saas-instant/shared`) selbst ein; es gibt keinen Parameter, sie wegzulassen oder zu verändern.
 *
 * Tabellenlayout und Inline-Stile, weil E-Mail-Programme weder Flexbox noch eine verlässliche Kaskade kennen.
 */
export function transactionalLayout(body: Body): FramedMail {
  const preview = (body.preheader ?? preheaderFrom(body.text)).trim();
  const html = mailDocument({
    titleHtml: escapeContent(body.subject),
    previewHtml: escapeContent(preview),
    bodyHtml: body.html,
    ...(body.brand ? { brand: body.brand } : {}),
  });
  return { html, text: mailText(body.text, body.brand) };
}
