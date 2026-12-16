/**
 * Generates the installed-app icons in public/brand/pwa from the full Bodhinox Connect logo PNG
 * (2172 x 724, mark on the left; not kept in the repo). Run once when the logo changes:
 *   node scripts/generate-pwa-icons.cjs <path to bodhinox-connect-logo.png>
 */
const path = require('node:path');
const sharp = require('sharp');

const BACKGROUND = '#f8f7f4';
const OUT = path.join(__dirname, '..', 'public', 'brand', 'pwa');
// The square mark's columns in the 2172 px wide logo (the wordmark starts at about 784).
const MARK_WIDTH = 766;

async function main(source) {
  if (!source) throw new Error('Pass the path of the logo PNG');
  const { height } = await sharp(source).metadata();
  const cropped = await sharp(source).extract({ left: 0, top: 0, width: MARK_WIDTH, height }).png().toBuffer();
  const mark = await sharp(cropped).trim().png().toBuffer();
  // `share` is the part of the icon's side the mark fills; a maskable icon keeps it inside the safe circle.
  const icon = async (file, size, share) => {
    const inner = Math.round(size * share);
    const art = await sharp(mark).resize(inner, inner, { fit: 'inside' }).png().toBuffer();
    await sharp({ create: { width: size, height: size, channels: 3, background: BACKGROUND } })
      .composite([{ input: art, gravity: 'centre' }])
      .removeAlpha()
      .png({ compressionLevel: 9 })
      .toFile(path.join(OUT, file));
  };
  await icon('icon-192.png', 192, 0.84);
  await icon('icon-512.png', 512, 0.84);
  await icon('icon-maskable-512.png', 512, 0.6);
  await icon('apple-touch-icon-180.png', 180, 0.76);
}

main(process.argv[2]).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
