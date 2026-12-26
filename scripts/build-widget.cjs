// Builds the two scripts a customer's site loads, each one minified IIFE (es2018, no source map, no comments):
//   src/widget-loader (v1.2-w4)  -> public/widget/v1.js         the website chat loader
//   src/widget-popups (v2.2-f)   -> public/widget/popups-v1.js  the website pop-ups, added by the loader
// The committed files are what ships; they are not built by `npm run build` or Docker. src/widget-loader/build.test.ts
// fails when a committed file drifts.
//   node scripts/build-widget.cjs          write both files
//   node scripts/build-widget.cjs --check  fail if a committed file differs or is over its gzipped size
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const OUT = path.join(root, 'public', 'widget', 'v1.js');
const POPUPS_OUT = path.join(root, 'public', 'widget', 'popups-v1.js');
const GZIP_BUDGET = 6400;
const POPUPS_GZIP_BUDGET = 5120;

async function bundle(folder) {
  const esbuild = require('esbuild');
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'src', folder, 'index.ts')],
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
const buildWidget = () => bundle('widget-loader');
const buildPopups = () => bundle('widget-popups');

const gzipSize = (text) => zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).length;

async function main() {
  for (const [build, out, budget] of [[buildWidget, OUT, GZIP_BUDGET], [buildPopups, POPUPS_OUT, POPUPS_GZIP_BUDGET]]) {
    const name = path.relative(root, out).replace(/\\/g, '/');
    const built = await build();
    const size = gzipSize(built);
    if (process.argv.includes('--check')) {
      const committed = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '') : '';
      if (committed !== built) throw new Error(`${name} is out of date: run npm run build:widget`);
    } else {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, built);
    }
    if (size >= budget) throw new Error(`${name} is ${size} bytes gzipped (budget ${budget})`);
    console.log(`${name} (${size} bytes gzipped)`);
  }
}

module.exports = { buildWidget, buildPopups, gzipSize, GZIP_BUDGET, POPUPS_GZIP_BUDGET, OUT, POPUPS_OUT };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
