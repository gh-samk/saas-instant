import { createHash } from 'crypto';

/**
 * Zahlende Buchung: AGB und AVV müssen vor der Bestätigung angenommen sein. Der Wortlaut kommt vom Server; er IST der
 * gespeicherte Nachweis (Audit-Eintrag `registration.confirmed`, Feld `accepted`), nie ein Wert aus dem Formular.
 */
export const PAID_TERMS = [
  { name: 'terms', label: 'Wir haben die Allgemeinen Geschäftsbedingungen (AGB) gelesen und nehmen sie an.' },
  { name: 'dpa', label: 'Wir haben den Auftragsverarbeitungsvertrag (AVV) gelesen und schließen ihn ab.' },
] as const;

/** Die Namen der angekreuzten Felder aus einem Formular-Body; `null`, wenn nicht beide `ja` sind. */
export function acceptedTerms(body: unknown): string[] | null {
  const values = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  return PAID_TERMS.every((term) => values[term.name] === 'ja') ? PAID_TERMS.map((term) => term.label) : null;
}

export interface TermsLink {
  text: string;
  url: string;
}

/** Der Nachweis im Audit-Eintrag: Wortlaut, Fassungskennung und die gezeigten Verweise. */
export interface TermsProof {
  accepted: string[];
  termsEdition: string;
  termsLinks: TermsLink[];
}

/** Aus den Rechtslinks der App (Manifest `mail.legalLinks`) die, die AGB oder AVV meinen. */
export const termsLinks = (legal: readonly TermsLink[]): TermsLink[] =>
  legal.filter((link) => /AGB|Gesch.ftsbedingungen|AVV|Auftragsverarbeitung/i.test(link.text));

/**
 * Die Fassungskennung: SHA-256 über den angezeigten Wortlaut und die Verweise. Ändert sich eins davon, ändert sich die
 * Kennung. Ohne Verweise kommt sie nur aus dem Wortlaut; sie belegt dann nicht, WELCHE Fassung der Dokumente gemeint war.
 */
export function termsProof(legal: readonly TermsLink[]): TermsProof {
  const links = termsLinks(legal);
  const accepted = PAID_TERMS.map((term) => term.label);
  const termsEdition = createHash('sha256').update(JSON.stringify({ wording: accepted, links }), 'utf8').digest('hex');
  return { accepted, termsEdition, termsLinks: links };
}
