import { imageSize } from './image-size';

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function jpeg(w: number, h: number): Buffer {
  // SOI, APP0 (Länge 16), SOF0 mit Höhe und Breite.
  const app = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
  const sof = Buffer.alloc(19);
  Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]).copy(sof);
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, sof]);
}

describe('imageSize', () => {
  it('liest PNG und JPEG', () => {
    expect(imageSize(png(120, 80), 'image/png')).toEqual({ width: 120, height: 80 });
    expect(imageSize(jpeg(64, 64), 'image/jpeg')).toEqual({ width: 64, height: 64 });
  });
  it('gibt bei abgeschnittenen oder beschädigten Dateien null', () => {
    expect(imageSize(png(1, 1).subarray(0, 20), 'image/png')).toBeNull();
    expect(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg')).toBeNull();
  });
});
