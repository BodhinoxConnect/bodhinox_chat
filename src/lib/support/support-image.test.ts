// Image uploads are re-encoded with sharp (plan §3): EXIF/GPS is gone, a file whose decoder format
// differs from its sniffed type is refused, and a screenshot becomes WebP within 1600x1200 and 1 MB.
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { SupportFileError } from './file-sniff';
import { reencodeSupportImage } from './support-image';

const photo = (width = 64, height = 48) => sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } });

describe('reencodeSupportImage', () => {
  it('strips EXIF and GPS metadata from a JPEG', async () => {
    const input = await photo().jpeg().withExif({ IFD0: { Artist: 'Secret Person' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 58/1 0/1' } }).toBuffer();
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const out = await reencodeSupportImage(new Uint8Array(input), 'image/jpeg', 'file');
    const meta = await sharp(Buffer.from(out.bytes)).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.format).toBe('jpeg');
    expect(Buffer.from(out.bytes).includes(Buffer.from('Secret Person'))).toBe(false);
    expect(out).toMatchObject({ mime: 'image/jpeg', width: 64, height: 48 });
  });

  it('drops anything appended after the image (a polyglot)', async () => {
    const png = await photo().png().toBuffer();
    const polyglot = Buffer.concat([png, Buffer.from('<script>alert(1)</script>')]);
    const out = await reencodeSupportImage(new Uint8Array(polyglot), 'image/png', 'file');
    expect(Buffer.from(out.bytes).includes(Buffer.from('<script>'))).toBe(false);
  });

  it('refuses bytes whose decoded format is not the sniffed type, and unreadable bytes', async () => {
    const png = await photo().png().toBuffer();
    await expect(reencodeSupportImage(new Uint8Array(png), 'image/jpeg', 'file')).rejects.toMatchObject({ code: 'type_mismatch' });
    await expect(reencodeSupportImage(new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2]), 'image/jpeg', 'file')).rejects.toBeInstanceOf(SupportFileError);
  });

  it('makes screenshots WebP within 1600x1200 and 1 MB', async () => {
    const big = await photo(3200, 1800).png().toBuffer();
    const out = await reencodeSupportImage(new Uint8Array(big), 'image/png', 'screenshot');
    expect(out.mime).toBe('image/webp');
    expect(out.width).toBeLessThanOrEqual(1600);
    expect(out.height).toBeLessThanOrEqual(1200);
    expect(out.bytes.byteLength).toBeLessThanOrEqual(1024 * 1024);
    expect((await sharp(Buffer.from(out.bytes)).metadata()).format).toBe('webp');
  });
});
