// Photos made smaller in the browser before they are uploaded (A02, 220): canvas only, no package.

/** Longest side of a photo we send. */
export const PHOTO_MAX_SIDE = 1600;
const JPEG_QUALITY = 0.85;

/**
 * The photo as a JPEG of at most 1600 px, right way up. The same file when it is small enough already (up to 1600 px and
 * `maxBytes`) and of a type in `accept`, when it is no photo (moving GIF and SVG too), or when this browser cannot read it.
 */
export async function shrinkPhoto(file: File, maxBytes: number, accept: string): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  let bitmap: ImageBitmap | null = null;
  try {
    // from-image: a phone photo stored on its side is turned the way its camera says.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= maxBytes && accept.split(',').includes(file.type)) return file;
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
    return blob ? new File([blob], `${file.name.replace(/\.[^.]*$/, '') || 'photo'}.jpg`, { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  } finally {
    bitmap?.close();
  }
}
