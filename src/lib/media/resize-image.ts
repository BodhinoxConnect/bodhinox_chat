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
