/**
 * Whether bytes are a WOFF2 font and nothing else (backlog 297), by the W3C WOFF2 format: the signature, a header whose length is that of
 * the file, a table directory, one Brotli stream that unpacks to exactly the tables named there, and in them the mark of the "head" table.
 * Nothing may follow that stream but the format's own block of packed metadata (not read here; withoutMetadata cuts it off): private data, and bytes that
 * no part of the file names, are refused. So are collections, and fonts with SVG pictures in them. The browser checks the font again before it draws with it.
 */
import { promisify } from 'node:util';
import { brotliDecompress } from 'node:zlib';

/** Of the file, and of what it unpacks to: a small file can unpack to very much. */
export const SHOP_FONT_BYTES = 1024 * 1024;
const UNPACKED_BYTES = 16 * 1024 * 1024;

/** With `info`, Node also answers how many bytes the stream really took (its types do not say so). */
const unpack = promisify(brotliDecompress) as unknown as (data: Uint8Array, options: { maxOutputLength: number; info: true }) => Promise<{ buffer: Buffer; engine: { bytesWritten: number } }>;
const HEADER = 48, HEAD_MARK = 0x5f0f3cf5;
/** TrueType, Apple's TrueType ("true") and OpenType with CFF ("OTTO"). */
const FLAVORS = new Set([0x00010000, 0x74727565, 0x4f54544f]);
/** The format's own numbers of the tables this reads; 63 is a name written out. */
const CMAP = 0, HEAD = 1, HMTX = 3, MAXP = 4, GLYF = 10, LOCA = 11, CFF = 13, SVG = 36, NAMED = 63;

export async function isWoff2(bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength <= HEADER || bytes.byteLength > SHOP_FONT_BYTES) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = view.getUint16(12), packed = view.getUint32(20);
  if (view.getUint32(0) !== 0x774f4632 || !FLAVORS.has(view.getUint32(4)) || view.getUint32(8) !== bytes.byteLength || view.getUint16(14) !== 0 || tables < 1 || tables > 64) return false;
  const metaAt = view.getUint32(28), meta = view.getUint32(32);
  if (view.getUint32(40) || view.getUint32(44)) return false;

  let at = HEADER;
  const number = (): number => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = bytes[at++];
      if (byte === undefined || (i === 0 && byte === 0x80)) return NaN;
      value = value * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    return NaN;
  };
  const found = new Set<number>();
  let total = 0, head = -1;
  for (let i = 0; i < tables; i++) {
    const flags = bytes[at++] ?? NaN, known = flags & 0x3f, version = flags >> 6;
    let table = known;
    if (known === NAMED) {
      const name = String.fromCharCode(...bytes.subarray(at, at + 4));
      at += 4;
      table = name === 'CFF2' ? CFF : name === 'SVG ' ? SVG : NAMED;
    }
    const full = number();
    // Letter shapes are rewritten unless they say not to (3); any other table only when it says so.
    const size = (table === GLYF || table === LOCA ? version !== 3 : version !== 0) ? number() : full;
    if (!Number.isFinite(full) || !Number.isFinite(size) || (table !== NAMED && found.has(table))) return false;
    if (table === HEAD) { if (size < 54) return false; head = total; }
    found.add(table);
    total += size;
    if (total > UNPACKED_BYTES) return false;
  }
  if (![CMAP, HEAD, HMTX, MAXP].every((table) => found.has(table)) || !(found.has(GLYF) || found.has(CFF)) || found.has(SVG)) return false;
  // To the end of the file: the stream, then the metadata on the next multiple of 4, each followed by at most three zeros.
  const streamEnd = at + packed, end = meta ? metaAt + meta : streamEnd;
  if (!packed || (meta ? metaAt !== Math.ceil(streamEnd / 4) * 4 : metaAt !== 0) || end > bytes.byteLength || bytes.byteLength > Math.ceil(end / 4) * 4) return false;
  if ([...bytes.subarray(streamEnd, meta ? metaAt : undefined), ...bytes.subarray(end)].some(Boolean)) return false;
  try {
    const { buffer: data, engine } = await unpack(bytes.subarray(at, streamEnd), { maxOutputLength: total, info: true });
    return engine.bytesWritten === packed && data.byteLength === total && data.readUInt32BE(head + 12) === HEAD_MARK;
  } catch { return false; }
}

/** A font that passed isWoff2 without its block of metadata, which nothing here has looked into. It is the last part of the file, so the rest stays as it is. */
export function withoutMetadata(bytes: Uint8Array): Uint8Array {
  const from = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(28);
  if (!from) return bytes;
  const font = new Uint8Array(bytes.subarray(0, from)), header = new DataView(font.buffer);
  header.setUint32(8, from);
  for (const field of [28, 32, 36]) header.setUint32(field, 0);
  return font;
}
