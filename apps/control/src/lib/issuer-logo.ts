import { ICON_MAX_PX, ICON_MIN_PX, ICON_RATIO } from '@saas-instant/shared';

/** Logo-Vorgaben der Firmendaten; der Server prüft dieselben Grenzen erneut. */
export const LOGO_MAX_BYTES = 512 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg'] as const;

export type LogoProblem = 'type' | 'size' | 'empty';

/** Prüft die Datei vor dem Hochladen: nur PNG/JPEG, höchstens 512 KB, nicht leer. */
export function validateLogoFile(file: { type: string; size: number }): LogoProblem | null {
  if (!(LOGO_TYPES as readonly string[]).includes(file.type)) return 'type';
  if (file.size <= 0) return 'empty';
  if (file.size > LOGO_MAX_BYTES) return 'size';
  return null;
}

/** Icon-Grenzen kommen aus `@saas-instant/shared`; der Server prüft dasselbe erneut. */
export type IconProblem = 'not_square' | 'too_small' | 'too_large' | 'unreadable';

export function validateIconSize(size: { width: number; height: number } | null): IconProblem | null {
  if (!size || size.width <= 0 || size.height <= 0) return 'unreadable';
  if (Math.max(size.width, size.height) > ICON_MAX_PX) return 'too_large';
  const ratio = size.width / size.height;
  if (ratio < ICON_RATIO.min || ratio > ICON_RATIO.max) return 'not_square';
  return Math.min(size.width, size.height) < ICON_MIN_PX ? 'too_small' : null;
}

/** Liest die Pixelmaße einer Bilddatei im Browser; `null`, wenn sie sich nicht laden lässt. */
export function readImageSize(file: File): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

/** Rückfall-Regel: im Dunkelmodus das dunkle Bild, fehlt es das helle; im hellen Modus immer das helle. */
export function pickForMode<T>(light: T | null, dark: T | null, isDark: boolean): T | null {
  return isDark ? (dark ?? light) : light;
}
