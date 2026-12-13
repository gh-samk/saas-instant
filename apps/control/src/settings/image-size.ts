/**
 * Pixelmaße von PNG und JPEG aus den Dateikopf-Bytes (ohne Bildbibliothek).
 * `null` = Datei zu kurz oder kein auffindbarer Kopf (beschädigt).
 */
export function imageSize(
  data: Buffer,
  mime: 'image/png' | 'image/jpeg',
): { width: number; height: number } | null {
  if (mime === 'image/png') {
    // Signatur (8) + Chunk-Länge (4) + "IHDR" (4), dann Breite und Höhe.
    if (data.length < 24 || data.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  return scanJpeg(data).size;
}

/** Läuft die JPEG-Marker bis SOS ab; mehr als ein SOF vor SOS gilt als beschädigt (`size` null). */
function scanJpeg(data: Buffer): { size: { width: number; height: number } | null; sos: boolean } {
  let size: { width: number; height: number } | null = null;
  let i = 2;
  while (i + 4 <= data.length) {
    if (data[i] !== 0xff) return { size: null, sos: false };
    const marker = data[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xda) return { size, sos: true };
    // SOF0..SOF15 tragen die Maße, außer DHT (C4), JPG (C8) und DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size || i + 9 > data.length) return { size: null, sos: false };
      size = { width: data.readUInt16BE(i + 7), height: data.readUInt16BE(i + 5) };
    }
    i += 2 + data.readUInt16BE(i + 2);
  }
  return { size, sos: false };
}

/** Ist die Datei vollständig? PNG: mindestens ein IDAT, IEND als letzter Chunk. JPEG: SOS und Ende FF D9. */
export function isComplete(data: Buffer, mime: 'image/png' | 'image/jpeg'): boolean {
  if (mime === 'image/jpeg') {
    return data.length >= 2 && data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9 && scanJpeg(data).sos;
  }
  let off = 8;
  let idat = false;
  while (off + 12 <= data.length) {
    const end = off + 12 + data.readUInt32BE(off);
    if (end > data.length) return false;
    const type = data.toString('latin1', off + 4, off + 8);
    idat ||= type === 'IDAT';
    if (type === 'IEND') return idat && end === data.length;
    off = end;
  }
  return false;
}
