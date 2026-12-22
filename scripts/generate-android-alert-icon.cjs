/**
 * Generates public/brand/pwa/icon-monochrome-512.png from icon-512.png: the mark as a white shape on a
 * transparent ground. Android draws alert icons from transparency alone, so the full-colour icon would
 * show as a plain square. Run after generate-pwa-icons.cjs when the logo changes:
 *   node scripts/generate-android-alert-icon.cjs
 */
const path = require('node:path');
const sharp = require('sharp');

const DIR = path.join(__dirname, '..', 'public', 'brand', 'pwa');
// The icon's ground (#f8f7f4) has a blue value of 244; the orange and black of the mark are below 60.
const GROUND_BLUE = 244;

async function main() {
  const { data, info } = await sharp(path.join(DIR, 'icon-512.png')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.alloc(info.width * info.height * 4, 255);
  for (let i = 0; i < info.width * info.height; i++) {
    const cover = (GROUND_BLUE - data[i * info.channels + 2]) / GROUND_BLUE;
    out[i * 4 + 3] = cover < 0.06 ? 0 : Math.min(255, Math.round(cover * 1.1 * 255));
  }
  await sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toFile(path.join(DIR, 'icon-monochrome-512.png'));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
