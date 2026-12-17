// How long an audio file can be, read from its frames before any provider call (v1.5-a). A length that the file only states is the
// sender's word, so it can make a file longer here but never shorter: what counts is the number of frames. Bytes that belong to no
// frame, and files whose frames cannot be read, count at the lowest voice bitrate. No decoding, no copies, and every loop moves
// forward, so a hostile file costs about one pass over at most 16 MB.
// Known limit: a crafted AAC or M4A file can still play longer than measured, by packing several short AAC frames where one belongs.
// Three things bound it: a packet too big for one AAC frame makes the file "not measured", the tokens are held for `heldSeconds`,
// and the file size is limited (overLength).

import type { AudioKind } from './audio';

/** 6 kbit/s, the lowest bitrate of Opus; the other voice formats start higher. */
export const LOWEST_BYTES_PER_SECOND = 750;

export interface AudioLength {
  /** How long the file plays, by its frames; when not measured, the bound from its size. */
  seconds: number;
  /** Counted from the frames; false when it is only the bound from the size. */
  measured: boolean;
  /** What to hold tokens for: `seconds`, and for AAC and M4A at least the size at a very low bitrate, since frames can be packed. */
  heldSeconds: number;
}

const unmeasured = (b: Uint8Array): AudioLength => {
  const seconds = b.length / LOWEST_BYTES_PER_SECOND;
  return { seconds, measured: false, heldSeconds: seconds };
};

/** The most one AAC frame can hold, per channel (6144 bits). */
const AAC_FRAME_BYTES = 768;
/** A voice note is mono or stereo; more stated channels (or none) give a file no more room to pack frames. */
const aacFrameLimit = (channels: number) => AAC_FRAME_BYTES * (channels === 2 ? 2 : 1);
/** Fewer bytes in a frame than real voice notes average (about 22 kbit/s at 44.1 kHz). */
const SMALL_AAC_FRAME_BYTES = 64;
/** A measured AAC file. `frameSeconds` is the length of one frame; held at `SMALL_AAC_FRAME_BYTES` a frame, never below the lowest bitrate. */
function aacLength(b: Uint8Array, seconds: number, frameSeconds: number): AudioLength {
  const packed = b.length / Math.max(LOWEST_BYTES_PER_SECOND, SMALL_AAC_FRAME_BYTES / frameSeconds);
  return { seconds, measured: true, heldSeconds: Math.max(seconds, packed) };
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

interface Frame {
  bytes: number;
  seconds: number;
  format: number;
  /** Holds, or can hold, more than one AAC frame. */
  packed?: boolean;
}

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
  const header = b[at + 1] & 1 ? 7 : 9;
  const channels = ((b[at + 2] & 1) << 2) | (b[at + 3] >> 6);
  const packed = (b[at + 6] & 3) > 0 || bytes - header > aacFrameLimit(channels);
  return { bytes, seconds: 1024 / rate, format: 0, packed };
}

/**
 * Walks the frames of one format (the first frame's, as decoders do for MP3); every other byte counts at the lowest bitrate. One
 * packed frame makes the whole file not measured.
 */
function frameLength(b: Uint8Array, start: number, read: (b: Uint8Array, at: number) => Frame | null): AudioLength {
  let seconds = 0, stray = 0, longest = 0, format: number | null = null;
  for (let at = start; at < b.length;) {
    const frame = read(b, at);
    if (!frame || (format !== null && frame.format !== format)) { stray++; at++; continue; }
    if (frame.packed) return unmeasured(b);
    format = frame.format;
    seconds += frame.seconds;
    longest = Math.max(longest, frame.seconds);
    at += frame.bytes;
  }
  if (format === null) return unmeasured(b);
  seconds += stray / LOWEST_BYTES_PER_SECOND;
  return read === adtsFrame ? aacLength(b, seconds, longest) : { seconds, measured: true, heldSeconds: seconds };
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

/** The core sample rate and channels of an `esds` box (AAC LC, HE-AAC and HE-AAC v2 only), else null. `at` is right after the box type. */
function esdsConfig(b: Uint8Array, at: number): { rate: number; channels: number } | null {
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
  const rate = AAC_RATES[((b[i] & 7) << 1) | (b[i + 1] >> 7)];
  return rate ? { rate, channels: (b[i + 1] >> 3) & 15 } : null;
}

/**
 * The samples in the tables, each counted as one AAC frame (1024 at the core rate). Not measured when any part is not plain AAC in
 * MP4, when a sample is too big for one frame, or when a sample's size cannot be read.
 */
function m4aLength(b: Uint8Array): AudioLength {
  const view = viewOf(b);
  const buffer = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  let frames = 0, stated = 0, rate = Infinity, limit = Infinity, largest = 0;
  /** The sample size a fragment states once for all its samples (`tfhd`). */
  let fragmentSize: number | null = null;

  /** Reads the size of every sample: one every `stride` bytes from `at`. */
  const sizes = (at: number, end: number, count: number, stride: number): boolean => {
    if (count > 0 && at + (count - 1) * stride + 4 > end) return false;
    for (let i = 0; i < count; i++) largest = Math.max(largest, view.getUint32(at + i * stride));
    return true;
  };

  const leaf = (type: string, at: number, end: number): boolean => {
    // Every one of these starts with a version byte and three bytes of flags.
    const size = end - at;
    if (type === 'stsz') {
      if (size < 12) return false;
      const each = view.getUint32(at + 4), count = view.getUint32(at + 8);
      frames += count;
      largest = Math.max(largest, each);
      return each > 0 || sizes(at + 12, end, count, 4);
    } else if (type === 'stz2') {
      // The compact table, which phones and channels do not write.
      return false;
    } else if (type === 'tfhd') {
      if (size < 8) return false;
      const flags = view.getUint32(at);
      const field = at + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0) + (flags & 8 ? 4 : 0);
      if (flags & 0x10 && field + 4 > end) return false;
      fragmentSize = flags & 0x10 ? view.getUint32(field) : null;
    } else if (type === 'trun') {
      if (size < 8) return false;
      const flags = view.getUint32(at), count = view.getUint32(at + 4);
      frames += count;
      if (!(flags & 0x200)) {
        largest = Math.max(largest, fragmentSize ?? Infinity);
        return true;
      }
      // Each sample has up to four fields: duration, size, flags, time offset.
      const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter((flag) => flags & flag).length;
      return sizes(at + 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0) + (flags & 0x100 ? 4 : 0), end, count, stride);
    } else if (type === 'mdhd' || type === 'mvhd') {
      const long = b[at] === 1;
      if (size < (long ? 32 : 20)) return false;
      const scale = view.getUint32(at + (long ? 20 : 12));
      const units = long ? Number(view.getBigUint64(at + 24)) : view.getUint32(at + 16);
      // All ones: the length is not known.
      if (scale > 0 && units !== (long ? Number(BigInt('0xffffffffffffffff')) : 0xffffffff)) stated = Math.max(stated, units / scale);
    } else if (type === 'stsd') {
      if (size < 16 || view.getUint32(at + 4) !== 1 || !ascii(b, at + 12, 'mp4a')) return false;
      // Every decoder configuration in the entry must be readable, and the lowest rate counts, so a decoy changes nothing. So for channels.
      let found = false;
      const entry = buffer.subarray(at + 16, end);
      for (let i = entry.indexOf('esds'); i !== -1; i = entry.indexOf('esds', i + 4)) {
        const own = esdsConfig(b, at + 16 + i + 4);
        if (own === null) return false;
        rate = Math.min(rate, own.rate);
        limit = Math.min(limit, aacFrameLimit(own.channels));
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

  if (!walk(0, b.length, 0) || frames === 0 || rate === Infinity || largest > limit) return unmeasured(b);
  return aacLength(b, Math.max(stated, (frames * 1024) / rate), 1024 / rate);
}

// ---------------------------------------------------------------------------

/**
 * How long this file plays, without decoding it (see the known limit at the top). WhatsApp and Instagram deliver Ogg Opus, M4A, MP3
 * and AAC, which are counted frame by frame.
 * shortcut: WAV, WebM, FLAC and other codecs count at the lowest bitrate, so only short ones pass; add a reader if a channel sends them.
 */
export function audioLength(b: Uint8Array, kind: AudioKind): AudioLength {
  if (kind === 'mp3') return frameLength(b, afterId3(b), mp3Frame);
  if (kind === 'aac') return frameLength(b, 0, adtsFrame);
  if (kind === 'm4a') return m4aLength(b);
  const seconds = kind === 'ogg' ? oggDurationSeconds(b) : null;
  return seconds === null ? unmeasured(b) : { seconds, measured: true, heldSeconds: seconds };
}
