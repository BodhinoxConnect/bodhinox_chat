// Photos made smaller in the browser before they are uploaded (A02, 220): canvas only, no package.

/** Longest side of a photo we send. */
export const PHOTO_MAX_SIDE = 1600;
const JPEG_QUALITY = 0.85;
/** Longer than this many times its width (a screenshot of a whole page): made smaller it could not be read. */
const LONG_RATIO = 2.5;

/** A moving WebP says so in its first 21 bytes: RIFF....WEBPVP8X, then the flags. */
export function isMovingWebpHead(head: Uint8Array): boolean {
  return String.fromCharCode(...head.slice(12, 16)) === 'VP8X' && (head[20] & 2) !== 0;
}

export async function isMovingWebp(file: File): Promise<boolean> {
  return file.type === 'image/webp' && isMovingWebpHead(new Uint8Array(await file.slice(0, 21).arrayBuffer()));
}

/** Meta's limits for a sticker, by whether it moves. */
export const STICKER_MAX_BYTES = { still: 100 * 1024, moving: 500 * 1024 } as const;
const STICKER_SIDE = 512;

/**
 * A sticker (A02, 244): the whole picture in 512 x 512 on a see-through ground, as WebP of at most 100 KB. A WebP that is
 * one already stays as it is, moving or not. Else why not: 'unreadable' (no picture we take), 'too_large' (a moving one
 * over 500 KB), 'needs_webp' (this browser cannot write WebP).
 */
export async function toSticker(file: File): Promise<File | 'unreadable' | 'too_large' | 'needs_webp'> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return 'unreadable';
  let bitmap: ImageBitmap | null = null;
  try {
    if (await isMovingWebp(file)) return file.size <= STICKER_MAX_BYTES.moving ? file : 'too_large';
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const { width, height } = bitmap;
    const small = file.type === 'image/webp' && file.size <= STICKER_MAX_BYTES.still;
    if (small && width === STICKER_SIDE && height === STICKER_SIDE) return file;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = STICKER_SIDE;
    const context = canvas.getContext('2d');
    if (!context) return 'unreadable';
    const scale = STICKER_SIDE / Math.max(width, height);
    context.drawImage(bitmap, (STICKER_SIDE - width * scale) / 2, (STICKER_SIDE - height * scale) / 2, width * scale, height * scale);
    for (const quality of [0.9, 0.75, 0.5, 0.25, 0.05]) {
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/webp', quality));
      // A browser that cannot write WebP gives a PNG.
      if (blob?.type !== 'image/webp') return small ? file : 'needs_webp';
      if (blob.size <= STICKER_MAX_BYTES.still) return new File([blob], `${file.name.replace(/\.[^.]*$/, '') || 'sticker'}.webp`, { type: 'image/webp' });
    }
    return 'too_large';
  } catch {
    return 'unreadable';
  } finally {
    bitmap?.close();
  }
}

/**
 * The photo as a JPEG of at most 1600 px, right way up. The same file when it is small enough already (up to 1600 px and
 * `maxBytes`) and of a type in `accept`, when it is no photo (GIF, moving WebP and SVG too), when this browser cannot read
 * it, and, if it may be sent as it is, when it is very long or the JPEG would not be smaller.
 */
export async function shrinkPhoto(file: File, maxBytes: number, accept: string): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  let bitmap: ImageBitmap | null = null;
  try {
    if (await isMovingWebp(file)) return file;
    // from-image: a phone photo stored on its side is turned the way its camera says.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const allowed = file.size <= maxBytes && accept.split(',').includes(file.type);
    if (scale === 1 && allowed) return file;
    // WhatsApp refuses a WebP over 4096 px, so a large one is always made again.
    const mayStay = allowed && file.type !== 'image/webp';
    if (mayStay && Math.max(bitmap.width, bitmap.height) > LONG_RATIO * Math.min(bitmap.width, bitmap.height)) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return file;
    // JPEG has no see-through parts: white, not black, behind them.
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', JPEG_QUALITY));
    return blob && !(mayStay && blob.size >= file.size) ? new File([blob], `${file.name.replace(/\.[^.]*$/, '') || 'photo'}.jpg`, { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}
