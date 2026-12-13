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

/** Icons: quadratisch (Seitenverhältnis 0,9–1,1), mindestens 32 px. Der Server prüft dasselbe erneut. */
export const ICON_MIN_PX = 32;
export type IconProblem = 'not_square' | 'too_small' | 'unreadable';

export function validateIconSize(size: { width: number; height: number } | null): IconProblem | null {
  if (!size || size.width <= 0 || size.height <= 0) return 'unreadable';
  const ratio = size.width / size.height;
  if (ratio < 0.9 || ratio > 1.1) return 'not_square';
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
