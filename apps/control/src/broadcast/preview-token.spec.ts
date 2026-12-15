import { keyring } from '../crypto/keyring';
import { BroadcastSendController } from './broadcast-send.controller';
import { PreviewMismatchError } from './broadcast.errors';
import { PREVIEW_VALID_MS, previewKey, previewMatches, signPreview } from './preview-token';

const CONTENT = { appSlug: 'app-a', subject: 'Wartung', text: 'Am Sonntag gibt es eine Wartung.', userId: 'u1' };

beforeAll(() => keyring.set(Buffer.alloc(32, 7)));
afterAll(() => keyring.clear());

describe('Vorschau-Token', () => {
  it('passt zum unveränderten Inhalt', () => {
    expect(previewMatches(signPreview(CONTENT), CONTENT)).toBe(true);
  });

  it.each([
    ['veränderter Text', { text: 'Ganz anderer Text.' }],
    ['veränderter Betreff', { subject: 'Werbung' }],
    ['andere App', { appSlug: 'app-b' }],
    ['andere Person', { userId: 'u2' }],
  ])('lehnt %s ab', (_name, change) => {
    expect(previewMatches(signPreview(CONTENT), { ...CONTENT, ...change })).toBe(false);
  });

  it('lehnt ein abgelaufenes Token ab', () => {
    const token = signPreview(CONTENT, Date.now() - PREVIEW_VALID_MS - 1000);
    expect(previewMatches(token, CONTENT)).toBe(false);
  });

  it('lehnt ein verändertes Ablaufdatum und Unsinn ab', () => {
    const [, signature] = signPreview(CONTENT).split('.');
    expect(previewMatches(`${Date.now() + 10 * PREVIEW_VALID_MS}.${signature}`, CONTENT)).toBe(false);
    expect(previewMatches('', CONTENT)).toBe(false);
    expect(previewMatches('abc.def', CONTENT)).toBe(false);
  });

  it('nimmt nur das strenge Format an (keine Varianten, aus denen ein zweiter Versandschlüssel entstünde)', () => {
    const token = signPreview(CONTENT);
    const [expires, signature] = token.split('.') as [string, string];
    for (const variant of [`0${expires}.${signature}`, `${expires} .${signature}`, ` ${expires}.${signature}`, `${expires}.${signature.toUpperCase()}`, `${expires}e0.${signature}`, `${expires}.${signature}.x`, `${expires}.${signature}\n`]) {
      expect(previewMatches(variant, CONTENT)).toBe(false);
      expect(previewKey(variant)).toBeNull();
    }
    expect(previewMatches(token, CONTENT)).toBe(true);
  });

  it('der Versandschlüssel ist für dasselbe Token gleich und für ein anderes verschieden', () => {
    const a = signPreview(CONTENT, Date.now());
    const b = signPreview(CONTENT, Date.now() + 1000);
    expect(previewKey(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(previewKey(a)).toBe(previewKey(a));
    expect(previewKey(a)).not.toBe(previewKey(b));
  });

  it('Absenden mit verändertem Text endet mit 409 und stellt nichts ein', async () => {
    const enqueue = jest.fn();
    const controller = new BroadcastSendController({ enqueue } as never);
    const dto = { ...CONTENT, previewToken: signPreview(CONTENT) };
    const user = { id: 'u1', username: 'x' } as never;
    await expect(controller.send({ ...dto, text: 'Verändert' }, user, {} as never)).rejects.toBeInstanceOf(PreviewMismatchError);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
