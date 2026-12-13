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
  let i = 2;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) return null;
    const marker = data[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // SOF0..SOF15 tragen die Maße, außer DHT (C4), JPG (C8) und DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: data.readUInt16BE(i + 7), height: data.readUInt16BE(i + 5) };
    }
    i += 2 + data.readUInt16BE(i + 2);
  }
  return null;
}
