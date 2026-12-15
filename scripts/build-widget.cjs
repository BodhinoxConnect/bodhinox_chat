// Builds the website chat loader (v1.2-w4): src/widget-loader -> public/widget/v1.js, one minified
// IIFE (es2018, no source map, no comments). The committed file is what ships; it is not built by
// `npm run build` or Docker. src/widget-loader/build.test.ts fails when the committed file drifts.
//   node scripts/build-widget.cjs          write public/widget/v1.js
//   node scripts/build-widget.cjs --check  fail if the committed file differs or is 6 KB+ gzipped
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const OUT = path.join(root, 'public', 'widget', 'v1.js');
const GZIP_BUDGET = 6144;

async function buildWidget() {
  const esbuild = require('esbuild');
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'src', 'widget-loader', 'index.ts')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2018',
    platform: 'browser',
    write: false,
    legalComments: 'none',
    sourcemap: false,
    charset: 'utf8',
    logLevel: 'silent',
  });
  return result.outputFiles[0].text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

const gzipSize = (text) => zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).length;

async function main() {
  const built = await buildWidget();
  const size = gzipSize(built);
  if (process.argv.includes('--check')) {
    const committed = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '') : '';
    if (committed !== built) {
      console.error('public/widget/v1.js is out of date: run npm run build:widget');
      process.exit(1);
    }
    if (size >= GZIP_BUDGET) {
      console.error(`public/widget/v1.js is ${size} bytes gzipped (budget ${GZIP_BUDGET})`);
      process.exit(1);
    }
    console.log(`public/widget/v1.js is current (${size} bytes gzipped)`);
    return;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, built);
  console.log(`wrote public/widget/v1.js (${size} bytes gzipped)`);
  if (size >= GZIP_BUDGET) process.exit(1);
}

module.exports = { buildWidget, gzipSize, GZIP_BUDGET, OUT };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
