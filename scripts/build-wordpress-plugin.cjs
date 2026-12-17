// Builds the WordPress plugin's zip (v1.4-c): integrations/wordpress/bodhinox-connect -> public/downloads/bodhinox-connect.zip.
// Sorted files, LF line endings and a fixed date, so the content is repeatable. The committed file is what customers download;
// it is not built by `npm run build` or Docker. src/lib/integrations/woocommerce/plugin-zip.test.ts fails when it is out of date.
//   npm run build:wordpress-plugin
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const SOURCE = path.join(root, 'integrations', 'wordpress', 'bodhinox-connect');
const OUT = path.join(root, 'public', 'downloads', 'bodhinox-connect.zip');
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 1 January 2026, 00:00

/** Every plugin file as { name, data }, name with forward slashes under bodhinox-connect/. */
function pluginFiles() {
  return fs.readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
    .filter((file) => fs.statSync(path.join(SOURCE, file)).isFile())
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => !file.split('/').some((part) => part.startsWith('.')))
    .sort()
    .map((file) => ({ name: `bodhinox-connect/${file}`, data: Buffer.from(fs.readFileSync(path.join(SOURCE, file), 'utf8').replace(/\r\n/g, '\n')) }));
}

function buildPluginZip(files = pluginFiles()) {
  const bodies = [], directory = [];
  let offset = 0;
  for (const { name, data } of files) {
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const title = Buffer.from(name);
    const common = Buffer.alloc(26); // version needed .. extra length, the same in both headers
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x0800, 2); // UTF-8 names
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(DOS_DATE, 8);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(title.length, 22);
    bodies.push(Buffer.from('PK\x03\x04', 'latin1'), common, title, packed);
    const tail = Buffer.alloc(14); // comment length, disk, attributes, offset
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, title);
    offset += 30 + title.length + packed.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, list, end]);
}

module.exports = { buildPluginZip, pluginFiles, OUT };

if (require.main === module) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const zip = buildPluginZip();
  fs.writeFileSync(OUT, zip);
  console.log(`${path.relative(root, OUT)}: ${pluginFiles().length} files, ${zip.length} bytes`);
}
