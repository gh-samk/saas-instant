import { createHmac, hkdfSync, timingSafeEqual } from 'crypto';
import { keyring } from '../crypto/keyring';

/** So lange gilt eine Vorschau als Grundlage für das Absenden. */
export const PREVIEW_VALID_MS = 30 * 60 * 1000;

export interface PreviewContent {
  appSlug: string;
  subject: string;
  text: string;
  /** Die Vorschau gehört der Person, die sie angesehen hat. */
  userId: string;
}

/** Eigener Schlüssel für diesen Zweck, abgeleitet aus dem Schlüsselbund (nur bei entsperrtem Tresor vorhanden). */
const key = (): Buffer =>
  Buffer.from(hkdfSync('sha256', keyring.index(), 'saas-instant/notice-preview/v1', 'preview-token', 32));

const mac = (content: PreviewContent, expiresAt: number): Buffer =>
  createHmac('sha256', key())
    .update(JSON.stringify([content.appSlug, content.subject, content.text, content.userId, expiresAt]), 'utf8')
    .digest();

/** `<Ablauf in ms>.<HMAC-SHA256 hex>` über App, Betreff, Text und Person. */
export function signPreview(content: PreviewContent, now = Date.now()): string {
  const expiresAt = now + PREVIEW_VALID_MS;
  return `${expiresAt}.${mac(content, expiresAt).toString('hex')}`;
}

/** `true`, wenn das Token zu genau diesem Inhalt gehört und nicht abgelaufen ist. */
export function previewMatches(token: string, content: PreviewContent, now = Date.now()): boolean {
  const [expires, signature] = token.split('.');
  const expiresAt = Number(expires);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < now || !/^[0-9a-f]{64}$/.test(signature ?? '')) return false;
  return timingSafeEqual(mac(content, expiresAt), Buffer.from(signature!, 'hex'));
}
