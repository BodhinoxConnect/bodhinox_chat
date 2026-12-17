// How long an audio file can be, read from its frames before any provider call (v1.5-a). A length that the file only states is the
// sender's word, so it can make a file longer here but never shorter: what counts is how much audio the frames hold. Bytes that
// belong to no frame, and files whose frames cannot be read, count at the lowest voice bitrate. No decoding, no copies, and every
// loop moves forward, so a hostile file costs about one pass over at most 16 MB.

import type { AudioKind } from './audio';

/** 6 kbit/s, the lowest bitrate of Opus; the other voice formats start higher. */
export const LOWEST_BYTES_PER_SECOND = 750;

export interface AudioLength {
  /** The longest the file can play. */
  seconds: number;
  /** Counted from the frames; false when it is only the bound from the size. */
  measured: boolean;
}

function ascii(b: Uint8Array, at: number, text: string): boolean {
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}
const viewOf = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

// ---------------------------------------------------------------------------
// Ogg Opus

/** Samples (48 kHz) in one Opus packet, from its first two bytes (RFC 6716, section 3.1). */
function opusSamples(first: number, second: number): number {
  const config = first >> 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3];
  const code = first & 3;
  return frame * (code === 0 ? 1 : code === 3 ? second & 63 : 2);
}

/** The longer of the stated length (the last page's granule position minus the pre-skip) and the sum of the packets; null when it is no Opus. */
export function oggDurationSeconds(b: Uint8Array): number | null {
  if (!ascii(b, 0, 'OggS') || b.length < 47) return null;
  // The first page holds only the OpusHead packet, right after the page's segment table.
  const head = 27 + b[26];
  if (!ascii(b, head, 'OpusHead') || b.length < head + 12) return null;
  const view = viewOf(b);
  const buffer = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const preSkip = view.getUint16(head + 10, true);
  let stated = -1, packets = 0, pages = 0, parts = 0;
  for (let at = 0; at !== -1 && at + 27 <= b.length; pages++) {
    const granule = view.getBigInt64(at + 6, true);
    // -1: no packet ends on this page.
    if (at > 0 && granule >= BigInt(0)) stated = (Number(granule) - preSkip) / 48_000;
    const table = at + 27;
    // Pages that lie inside each other would be read over and over; a real file has fewer packet parts than bytes.
    parts += b[at + 26];
    if (parts > b.length) return Infinity;
    let body = table + b[at + 26];
    // A page that goes on with the packet of the page before starts with no packet header.
    let starts = (b[at + 5] & 1) === 0;
    for (let i = table; i < table + b[at + 26] && body < b.length; i++) {
      if (starts && pages > 0 && b[i] > 0 && !ascii(b, body, 'OpusTags') && !ascii(b, body, 'OpusHead')) packets += opusSamples(b[body], b[body + 1] ?? 0);
      body += b[i];
      starts = b[i] < 255;
    }
    // The next page follows directly; after junk or a cut page, the next one that can be found.
    at = ascii(b, body, 'OggS') ? body : buffer.indexOf('OggS', at + 4);
  }
  return stated < 0 && packets === 0 ? null : Math.max(stated, packets / 48_000);
}

// ---------------------------------------------------------------------------
// MP3 and raw AAC (ADTS): one header per frame

interface Frame { bytes: number; seconds: number; format: number }

const MP3_RATES = [44_100, 48_000, 32_000];
/** kbit/s by bitrate index, for: MPEG-1 layer I, II, III; MPEG-2 and 2.5 layer I; MPEG-2 and 2.5 layer II and III. */
const MP3_KBITS = [
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];

function mp3Frame(b: Uint8Array, at: number): Frame | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return null;
  const version = (b[at + 1] >> 3) & 3; // 0: MPEG-2.5, 2: MPEG-2, 3: MPEG-1
  const layer = 4 - ((b[at + 1] >> 1) & 3);
  const bitrate = b[at + 2] >> 4, rateIndex = (b[at + 2] >> 2) & 3, padding = (b[at + 2] >> 1) & 1;
  // Bitrate 0 ("free") does not say where the next frame starts.
  if (version === 1 || layer === 4 || bitrate === 0 || bitrate === 15 || rateIndex === 3) return null;
  const first = version === 3;
  const rate = MP3_RATES[rateIndex] / (first ? 1 : version === 2 ? 2 : 4);
  const bits = MP3_KBITS[first ? layer - 1 : layer === 1 ? 3 : 4][bitrate] * 1000;
  const samples = layer === 1 ? 384 : layer === 3 && !first ? 576 : 1152;
  const bytes = layer === 1 ? (Math.floor((12 * bits) / rate) + padding) * 4 : Math.floor((samples / 8) * bits / rate) + padding;
  return { bytes, seconds: samples / rate, format: ((b[at + 1] & 0xfe) << 2) | rateIndex };
}

/** Sample rates by index, shared by ADTS and the MP4 decoder configuration. */
const AAC_RATES = [96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000, 7_350];

function adtsFrame(b: Uint8Array, at: number): Frame | null {
  if (at + 7 > b.length || b[at] !== 0xff || (b[at + 1] & 0xf6) !== 0xf0) return null;
  const rate = AAC_RATES[(b[at + 2] >> 2) & 15];
  const bytes = ((b[at + 3] & 3) << 11) | (b[at + 4] << 3) | (b[at + 5] >> 5);
  if (!rate || bytes < 7) return null;
  return { bytes, seconds: (1024 * ((b[at + 6] & 3) + 1)) / rate, format: 0 };
}

/** Walks the frames of one format (the first frame's, as decoders do for MP3); every other byte counts at the lowest bitrate. */
function frameLength(b: Uint8Array, start: number, read: (b: Uint8Array, at: number) => Frame | null): AudioLength {
  let seconds = 0, stray = 0, format: number | null = null;
  for (let at = start; at < b.length;) {
    const frame = read(b, at);
    if (!frame || (format !== null && frame.format !== format)) { stray++; at++; continue; }
    format = frame.format;
    seconds += frame.seconds;
    at += frame.bytes;
  }
  return { seconds: seconds + stray / LOWEST_BYTES_PER_SECOND, measured: format !== null };
}

/** Where the audio starts after the ID3v2 tags (title, cover picture) that state a size inside the file. */
function afterId3(b: Uint8Array): number {
  let at = 0;
  while (ascii(b, at, 'ID3') && at + 10 <= b.length && ((b[at + 6] | b[at + 7] | b[at + 8] | b[at + 9]) & 0x80) === 0) {
    const size = 10 + (b[at + 6] << 21 | b[at + 7] << 14 | b[at + 8] << 7 | b[at + 9]) + (b[at + 5] & 0x10 ? 10 : 0);
    if (at + size >= b.length) break;
    at += size;
  }
  return at;
}

// ---------------------------------------------------------------------------
// M4A: the sample tables of an MP4 file with AAC

/** Boxes that only hold other boxes; nothing real nests deeper than moov/trak/mdia/minf/stbl. */
const MP4_PARENTS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'moof', 'traf']);
const MP4_MAX_DEPTH = 5;

/** The core sample rate of an `esds` box (AAC LC, HE-AAC and HE-AAC v2 only), else null. `at` is right after the box type. */
function esdsRate(b: Uint8Array, at: number): number | null {
  let i = at + 4;
  const open = (tag: number): boolean => {
    if (b[i++] !== tag) return false;
    for (let n = 0; n < 4; n++) if (!(b[i++] & 0x80)) return true;
    return false;
  };
  if (!open(3) || b[i + 2] !== 0) return null;
  i += 3;
  if (!open(4) || b[i] !== 0x40) return null;
  i += 13;
  if (!open(5) || i + 2 > b.length || ![2, 5, 29].includes(b[i] >> 3)) return null;
  return AAC_RATES[((b[i] & 7) << 1) | (b[i + 1] >> 7)] ?? null;
}

/** AAC frames in the sample tables, each 1024 samples at the core rate; null when any part is not plain AAC in MP4. */
function m4aSeconds(b: Uint8Array): number | null {
  const view = viewOf(b);
  const buffer = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  let frames = 0, stated = 0, rate = Infinity;

  const leaf = (type: string, at: number, end: number): boolean => {
    // Every one of these starts with a version byte and three bytes of flags.
    const size = end - at;
    if (type === 'stsz' || type === 'stz2') {
      if (size < 12) return false;
      frames += view.getUint32(at + 8);
    } else if (type === 'trun') {
      if (size < 8) return false;
      frames += view.getUint32(at + 4);
    } else if (type === 'mdhd' || type === 'mvhd') {
      const long = b[at] === 1;
      if (size < (long ? 32 : 20)) return false;
      const scale = view.getUint32(at + (long ? 20 : 12));
      const units = long ? Number(view.getBigUint64(at + 24)) : view.getUint32(at + 16);
      // All ones: the length is not known.
      if (scale > 0 && units !== (long ? Number(BigInt('0xffffffffffffffff')) : 0xffffffff)) stated = Math.max(stated, units / scale);
    } else if (type === 'stsd') {
      if (size < 16 || view.getUint32(at + 4) !== 1 || !ascii(b, at + 12, 'mp4a')) return false;
      // Every decoder configuration in the entry must be readable, and the lowest rate counts, so a decoy changes nothing.
      let found = false;
      const entry = buffer.subarray(at + 16, end);
      for (let i = entry.indexOf('esds'); i !== -1; i = entry.indexOf('esds', i + 4)) {
        const own = esdsRate(b, at + 16 + i + 4);
        if (own === null) return false;
        rate = Math.min(rate, own);
        found = true;
      }
      return found;
    }
    return true;
  };

  const walk = (from: number, to: number, depth: number): boolean => {
    for (let at = from; at + 8 <= to;) {
      const type = buffer.toString('latin1', at + 4, at + 8);
      let size = view.getUint32(at), header = 8;
      if (size === 1) {
        if (at + 16 > to) return false;
        size = Number(view.getBigUint64(at + 8));
        header = 16;
      } else if (size === 0) size = to - at;
      if (size < header) return false;
      // Only the audio data itself may be cut short.
      if (at + size > to && !(depth === 0 && type === 'mdat')) return false;
      const end = Math.min(to, at + size);
      if (MP4_PARENTS.has(type)) {
        if (depth === MP4_MAX_DEPTH || !walk(at + header, end, depth + 1)) return false;
      } else if (!leaf(type, at + header, end)) return false;
      at = end;
    }
    return true;
  };

  if (!walk(0, b.length, 0) || frames === 0 || rate === Infinity) return null;
  return Math.max(stated, (frames * 1024) / rate);
}

// ---------------------------------------------------------------------------

/**
 * The longest this file can play. WhatsApp and Instagram deliver Ogg Opus, M4A, MP3 and AAC, which are counted frame by frame.
 * shortcut: WAV, WebM, FLAC and other codecs count at the lowest bitrate, so only short ones pass; add a reader if a channel sends them.
 */
export function audioLength(b: Uint8Array, kind: AudioKind): AudioLength {
  if (kind === 'mp3') return frameLength(b, afterId3(b), mp3Frame);
  if (kind === 'aac') return frameLength(b, 0, adtsFrame);
  const seconds = kind === 'ogg' ? oggDurationSeconds(b) : kind === 'm4a' ? m4aSeconds(b) : null;
  return seconds === null ? { seconds: b.length / LOWEST_BYTES_PER_SECOND, measured: false } : { seconds, measured: true };
}
