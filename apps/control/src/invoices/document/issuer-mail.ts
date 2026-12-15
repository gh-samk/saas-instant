import { buildIssuerBlocks, type MailBrand } from '@saas-instant/shared';
import type { CurrentIssuer } from './issuer-mapping';

/** Design und Absendername einer Rechnungsmail: die des Ausstellers, nie die einer App. */
export interface IssuerMail {
  senderName: string;
  brand: MailBrand;
}

/**
 * Rechnungen und Zahlungserinnerungen kommen im Design des Ausstellers (Firmenprofil in SaaS-Instant): Name im Kopf, in der
 * Fußzeile Anschrift, Bank und Pflichtangaben, Akzentfarbe des Profils. Es gibt keinen Rückfall auf eine App-Marke.
 * shortcut: das Logo erscheint nur im PDF, nicht in der Mail (das Profil hält es als Datei, die Mail braucht eine https-Adresse),
 * zu ändern, sobald es eine öffentliche Logo-Adresse gibt.
 */
export function issuerMail(current: CurrentIssuer): IssuerMail {
  const blocks = buildIssuerBlocks(current.profile);
  const details = [
    blocks.companyLines.join(' · '),
    ...(blocks.contactLines.length > 0 ? [blocks.contactLines.join(' · ')] : []),
    ...(blocks.bankLines.length > 0 ? [blocks.bankLines.join(' · ')] : []),
    ...blocks.legalLines,
  ].filter((line) => line.trim() !== '');
  return {
    senderName: current.issuer.name,
    brand: {
      name: current.issuer.name,
      details,
      url: null,
      links: [],
      ...(current.accentColor !== null ? { accent: current.accentColor } : {}),
    },
  };
}
