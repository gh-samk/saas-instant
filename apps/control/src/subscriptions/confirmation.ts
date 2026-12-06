import { generateToken, hashToken } from '../common/one-time-token';

/**
 * Wie lange der Bestätigungslink (Double-Opt-in) gilt. Sieben Tage: lang genug, dass eine Mail
 * über das Wochenende nicht verfällt, kurz genug, dass ein liegengebliebener Link nicht ewig gilt.
 */
export const CONFIRM_VALID_DAYS = 7;

/** Weg 2: frühestens alle zehn Minuten und höchstens fünfmal am Tag je Abo eine neue Bestätigungsmail. */
export const CONFIRM_MIN_GAP_MS = 10 * 60 * 1000;
export const CONFIRM_MAX_PER_DAY = 5;

/**
 * Ein frischer Bestätigungslink: der Klartext verlässt den Prozess nur per Mail, in der Datenbank
 * steht ausschließlich der Hash (`Subscription.confirmTokenHash`) samt Ablauf.
 */
export function newConfirmation(now: Date = new Date()): {
  token: string;
  data: { confirmTokenHash: string; confirmTokenExpiresAt: Date };
} {
  const token = generateToken();
  return {
    token,
    data: {
      confirmTokenHash: hashToken(token),
      confirmTokenExpiresAt: new Date(now.getTime() + CONFIRM_VALID_DAYS * 24 * 60 * 60 * 1000),
    },
  };
}
