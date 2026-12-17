// Pure checks on the audio bytes, all before any provider call: size, type (by magic bytes, never the sender's content
// type) and length.

/** WhatsApp's own limit for audio. */
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const BYTES_PER_SECOND = 16 * 1024;

export type AudioKind = 'ogg' | 'mp3' | 'aac' | 'm4a' | 'wav' | 'webm' | 'flac';
export interface SniffedAudio { kind: AudioKind; mime: string; ext: string }

const KINDS: Record<AudioKind, SniffedAudio> = {
  ogg: { kind: 'ogg', mime: 'audio/ogg', ext: 'ogg' },
  mp3: { kind: 'mp3', mime: 'audio/mpeg', ext: 'mp3' },
  aac: { kind: 'aac', mime: 'audio/aac', ext: 'aac' },
  m4a: { kind: 'm4a', mime: 'audio/mp4', ext: 'm4a' },
  wav: { kind: 'wav', mime: 'audio/wav', ext: 'wav' },
  webm: { kind: 'webm', mime: 'audio/webm', ext: 'webm' },
  flac: { kind: 'flac', mime: 'audio/flac', ext: 'flac' },
};

const ascii = (b: Uint8Array, at: number, text: string) =>
  b.length >= at + text.length && [...text].every((c, i) => b[at + i] === c.charCodeAt(0));

/** The audio type, 'unsupported' for AMR (no provider takes it), or null when the bytes are not known audio. */
export function sniffAudio(b: Uint8Array): SniffedAudio | 'unsupported' | null {
  if (ascii(b, 0, 'OggS')) return KINDS.ogg;
  if (ascii(b, 0, 'ID3')) return KINDS.mp3;
  if (ascii(b, 0, 'fLaC')) return KINDS.flac;
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return KINDS.wav;
  if (ascii(b, 4, 'ftyp')) return KINDS.m4a;
  if (ascii(b, 0, '#!AMR')) return 'unsupported';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return KINDS.webm;
  if (b.length >= 2 && b[0] === 0xff) {
    // ADTS first: its sync word is also an MPEG sync, told apart by the layer bits (always 0 in ADTS).
    if ((b[1] & 0xf6) === 0xf0) return KINDS.aac;
    if ((b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return KINDS.mp3;
  }
  return null;
}

/** Length of an Ogg Opus file from its last page's granule position (48 kHz, minus the pre-skip); null when unreadable. */
export function oggDurationSeconds(b: Uint8Array): number | null {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (!ascii(b, 0, 'OggS') || b.length < 47) return null;
  // The first page holds only the OpusHead packet, right after the page's segment table.
  const head = 27 + b[26];
  if (!ascii(b, head, 'OpusHead') || b.length < head + 12) return null;
  const preSkip = view.getUint16(head + 10, true);
  const buffer = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  for (let i = buffer.lastIndexOf('OggS', b.length - 14); i > head; i = buffer.lastIndexOf('OggS', i - 1)) {
    const granule = view.getBigInt64(i + 6, true);
    if (granule < BigInt(0)) continue; // -1: no packet ends on this page
    const seconds = (Number(granule) - preSkip) / 48_000;
    return seconds >= 0 ? seconds : null;
  }
  return null;
}

/**
 * Whether the audio is longer than `maxSeconds`: a readable Ogg by its duration, and every file by size (an Ogg file
 * states its own duration, so its size is checked as well).
 * shortcut: size stands in for length outside Ogg; add a parser if real notes are wrongly refused.
 */
export function overLength(b: Uint8Array, kind: AudioKind, maxSeconds: number): boolean {
  if (b.length > maxSeconds * BYTES_PER_SECOND) return true;
  const seconds = kind === 'ogg' ? oggDurationSeconds(b) : null;
  return seconds !== null && seconds > maxSeconds;
}
