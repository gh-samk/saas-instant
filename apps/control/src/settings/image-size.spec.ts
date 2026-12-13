import { imageSize, isComplete } from './image-size';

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
  it('JPEG mit zwei SOF-Markern vor SOS ist nicht lesbar', () => {
    const sof = jpeg(64, 64).subarray(18);
    expect(imageSize(Buffer.concat([jpeg(64, 64), sof]), 'image/jpeg')).toBeNull();
  });
});

describe('isComplete', () => {
  const chunk = (type: string, len = 0) => {
    const b = Buffer.alloc(12 + len);
    b.writeUInt32BE(len, 0);
    b.write(type, 4, 'latin1');
    return b;
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = chunk('IHDR', 13);

  it('PNG braucht IDAT und IEND als letzten Chunk', () => {
    expect(isComplete(Buffer.concat([sig, ihdr, chunk('IDAT', 4), chunk('IEND')]), 'image/png')).toBe(true);
    expect(isComplete(Buffer.concat([sig, ihdr, chunk('IDAT', 4)]), 'image/png')).toBe(false);
    expect(isComplete(Buffer.concat([sig, ihdr, chunk('IEND')]), 'image/png')).toBe(false);
    expect(isComplete(Buffer.concat([sig, ihdr, chunk('IDAT', 4), chunk('IEND'), Buffer.from([0])]), 'image/png')).toBe(false);
    expect(isComplete(Buffer.concat([sig, ihdr, chunk('IDAT', 40)]).subarray(0, 40), 'image/png')).toBe(false);
  });

  it('JPEG braucht SOS und endet mit FF D9', () => {
    const sos = Buffer.from([0xff, 0xda, 0x00, 0x02]);
    const eoi = Buffer.from([0xff, 0xd9]);
    expect(isComplete(Buffer.concat([jpeg(64, 64), sos, Buffer.from([1, 2]), eoi]), 'image/jpeg')).toBe(true);
    expect(isComplete(Buffer.concat([jpeg(64, 64), sos, Buffer.from([1, 2])]), 'image/jpeg')).toBe(false);
    expect(isComplete(Buffer.concat([jpeg(64, 64), eoi]), 'image/jpeg')).toBe(false);
  });
});
