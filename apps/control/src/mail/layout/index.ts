/** Der Mailrahmen als ein Baustein: `../mail.service.ts` lädt ihn von hier. */
export {
  MAIL_COLOR_VALUES,
  MAIL_FONT,
  MAIL_TOKENS,
} from './brand';
export type { MailLine } from './sanitizer';
export type { FramedMail, Body } from './layout';
export { transactionalLayout } from './layout';
export {
  ALLOWED_TAGS,
  escapeContent,
  htmlFromText,
  sanitize,
  textFrom,
  htmlFromLines,
  linesFromFixedText,
  plainFromLines,
  BUTTON_URL,
} from './sanitizer';
