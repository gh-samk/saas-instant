import { keyring } from '../crypto/keyring';
import { BroadcastSendController } from './broadcast-send.controller';
import { PreviewMismatchError } from './broadcast.errors';
import { PREVIEW_VALID_MS, previewMatches, signPreview } from './preview-token';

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

  it('Absenden mit verändertem Text endet mit 409 und stellt nichts ein', async () => {
    const enqueue = jest.fn();
    const controller = new BroadcastSendController({ enqueue } as never);
    const dto = { ...CONTENT, previewToken: signPreview(CONTENT) };
    const user = { id: 'u1', username: 'x' } as never;
    await expect(controller.send({ ...dto, text: 'Verändert' }, user, {} as never)).rejects.toBeInstanceOf(PreviewMismatchError);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
