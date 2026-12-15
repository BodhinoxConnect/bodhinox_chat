// Re-encodes every Khaga Support image upload with sharp before it is stored (plan §3): the output
// has no EXIF/GPS or other metadata, and a file that is an image and something else at once (a
// polyglot) comes out as a plain image. Screenshots become WebP of at most 1600×1200 and 1 MB.
// Decoding is bounded (40 megapixels), and sharp's own format detection must agree with the sniffed
// type. Server only.

import { SUPPORT_FILE_LIMITS, SupportFileError, type SupportMime } from './file-sniff';

export interface EncodedImage { bytes: Uint8Array; mime: SupportMime; width: number; height: number }

const FORMAT: Record<string, SupportMime> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const MAX_PIXELS = 40_000_000;
const SCREENSHOT_QUALITIES = [80, 65, 50, 35];

export async function reencodeSupportImage(input: Uint8Array, mime: SupportMime, kind: 'file' | 'screenshot'): Promise<EncodedImage> {
  const sharp = (await import('sharp')).default;
  const animated = mime === 'image/gif' && kind === 'file';
  const open = () => sharp(input, { limitInputPixels: MAX_PIXELS, animated, failOn: 'error' });
  let format: string | undefined;
  try {
    format = (await open().metadata()).format;
  } catch {
    throw new SupportFileError('unreadable');
  }
  if (!format || FORMAT[format] !== mime) throw new SupportFileError('type_mismatch');
  try {
    if (kind === 'screenshot') {
      for (const quality of SCREENSHOT_QUALITIES) {
        const { data, info } = await open().rotate()
          .resize({ width: SUPPORT_FILE_LIMITS.screenshotWidth, height: SUPPORT_FILE_LIMITS.screenshotHeight, fit: 'inside', withoutEnlargement: true })
          .webp({ quality }).toBuffer({ resolveWithObject: true });
        if (data.byteLength <= SUPPORT_FILE_LIMITS.screenshotBytes) return { bytes: new Uint8Array(data), mime: 'image/webp', width: info.width, height: info.height };
      }
      throw new SupportFileError('too_large');
    }
    // Same format out as in; metadata is never copied (no withMetadata()).
    const pipeline = animated ? open() : open().rotate();
    const encoded = mime === 'image/png' ? pipeline.png({ compressionLevel: 9 })
      : mime === 'image/jpeg' ? pipeline.jpeg({ quality: 88, mozjpeg: true })
        : mime === 'image/webp' ? pipeline.webp({ quality: 90 })
          : pipeline.gif();
    const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
    if (data.byteLength > SUPPORT_FILE_LIMITS.fileBytes) throw new SupportFileError('too_large');
    // An animated GIF reports the stacked height of all frames: the page height is one frame.
    const height = animated && info.pageHeight ? info.pageHeight : info.height;
    return { bytes: new Uint8Array(data), mime, width: info.width, height };
  } catch (error) {
    if (error instanceof SupportFileError) throw error;
    throw new SupportFileError('unreadable');
  }
}
