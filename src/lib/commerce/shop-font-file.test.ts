// Backlog 297: only a real WOFF2 font passes, by its bytes. The good files are the shop's own vendored fonts.
import { readdirSync, readFileSync } from 'node:fs';
import { brotliCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { isWoff2, SHOP_FONT_BYTES, withoutMetadata } from './shop-font-file';

const ROOT = 'src/app/fonts/shop';
const fonts = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.woff2')).map((name) => `${ROOT}/${name}`);
const good = () => new Uint8Array(readFileSync(fonts[0]));
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const changed = (change: (bytes: Uint8Array, at: DataView) => void) => { const bytes = good(); change(bytes, view(bytes)); return bytes; };

/** A file with this table directory and content, its header filled in correctly. */
function built(directory: number[], content: Uint8Array, tables = 1) {
  const packed = brotliCompressSync(content), bytes = new Uint8Array(48 + directory.length + packed.length), at = view(bytes);
  at.setUint32(0, 0x774f4632); at.setUint32(4, 0x00010000); at.setUint32(8, bytes.length); at.setUint16(12, tables); at.setUint32(20, packed.length);
  bytes.set(directory, 48); bytes.set(packed, 48 + directory.length);
  return bytes;
}
/** cmap, head, hmtx, maxp and CFF: small, with the mark of "head" in its place. */
const SMALL = [0, 4, 1, 54, 3, 4, 4, 6, 13, 4];
const small = (mark = 0x5f0f3cf5) => { const content = new Uint8Array(72); view(content).setUint32(4 + 12, mark); return content; };

describe('isWoff2', () => {
  it('takes every font the shop already has, and a small one with CFF letters', async () => {
    expect(fonts.length).toBeGreaterThan(20);
    for (const font of fonts) expect(await isWoff2(new Uint8Array(readFileSync(font))), font).toBe(true);
    expect(await isWoff2(built(SMALL, small(), 5))).toBe(true);
  });

  it('refuses pages, pictures and other fonts, also behind the signature of a WOFF2 file', async () => {
    const text = (value: string) => new TextEncoder().encode(value.padEnd(200, ' '));
    for (const value of ['<!doctype html><script>alert(1)</script>', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', 'wOF2<script>alert(1)</script>', 'wOFF', 'OTTO', '\x00\x01\x00\x00', ''])
      expect(await isWoff2(text(value)), value).toBe(false);
    expect(await isWoff2(new Uint8Array())).toBe(false);
    // A right header before something else.
    expect(await isWoff2(changed((bytes) => bytes.set(new TextEncoder().encode('<script>alert(1)</script>'), 48)))).toBe(false);
  });

  it('refuses a cut, longer, changed or too large file', async () => {
    const bytes = good();
    expect(await isWoff2(bytes.subarray(0, -1))).toBe(false);
    expect(await isWoff2(new Uint8Array([...bytes, 60]))).toBe(false);
    expect(await isWoff2(changed((b) => b.fill(0, b.length - 400)))).toBe(false);
    expect(await isWoff2(changed((_, at) => at.setUint32(4, 0x74746366))), 'a collection').toBe(false);
    expect(await isWoff2(changed((_, at) => { at.setUint32(40, at.byteLength); at.setUint32(44, 1); })), 'a block outside the file').toBe(false);
    // More than the font: behind it with a right length, in a private block, or in a block that is not where it belongs.
    const more = (extra: number[], set?: (at: DataView, from: number) => void) => {
      const from = Math.ceil(bytes.length / 4) * 4, longer = new Uint8Array(from + extra.length);
      longer.set(bytes); longer.set(extra, from);
      view(longer).setUint32(8, longer.length); set?.(view(longer), from);
      return isWoff2(longer);
    };
    expect(await more([60, 115, 62, 0]), 'unnamed bytes').toBe(false);
    expect(await more([60, 115, 62, 0], (at, from) => { at.setUint32(40, from); at.setUint32(44, 3); }), 'private data').toBe(false);
    expect(await more([1, 2, 3, 4, 5, 6, 7, 8], (at, from) => { at.setUint32(28, from + 4); at.setUint32(32, 4); }), 'a gap').toBe(false);
    let described: Uint8Array = bytes;
    expect(await more([1, 2, 3], (at, from) => { at.setUint32(28, from); at.setUint32(32, 3); at.setUint32(36, 9); described = new Uint8Array(at.buffer); }), 'metadata').toBe(true);
    // It passes, but is not kept: what is left is the same font as before.
    const plain = withoutMetadata(described);
    expect(plain.length).toBe(described.length - 3);
    expect(plain.subarray(0, bytes.length)).toEqual(bytes);
    expect(await isWoff2(plain)).toBe(true);
    expect(withoutMetadata(bytes)).toBe(bytes);
    const large = new Uint8Array(SHOP_FONT_BYTES + 1);
    large.set(bytes); view(large).setUint32(8, large.length);
    expect(await isWoff2(large)).toBe(false);
  });

  it('refuses pictures in letters, missing tables, a wrong "head", and a file that unpacks to more than it says', async () => {
    expect(await isWoff2(built([...SMALL, 36, 4], new Uint8Array([...small(), 0, 0, 0, 0]), 6)), 'SVG').toBe(false);
    expect(await isWoff2(built([...SMALL, 63, 83, 86, 71, 32, 4], new Uint8Array([...small(), 0, 0, 0, 0]), 6)), 'SVG by name').toBe(false);
    expect(await isWoff2(built(SMALL.slice(0, 8), small().subarray(0, 68), 4)), 'no letters').toBe(false);
    expect(await isWoff2(built(SMALL, small(0), 5))).toBe(false);
    const padded = new Uint8Array([...built(SMALL, small(), 5), 60, 115, 62, 0]), at = view(padded);
    at.setUint32(8, padded.length); at.setUint32(20, at.getUint32(20) + 4);
    expect(await isWoff2(padded), 'bytes behind the stream, counted as part of it').toBe(false);
    expect(await isWoff2(built(SMALL, new Uint8Array([...small(), ...new Uint8Array(5_000_000)]), 5)), 'a bomb').toBe(false);
    // Names more than it may unpack to: 127 MB of "CFF".
    expect(await isWoff2(built([...SMALL.slice(0, 9), 0xbc, 0xc0, 0x80, 0x00], small(), 5))).toBe(false);
  });
});
