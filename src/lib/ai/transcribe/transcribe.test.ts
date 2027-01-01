// v1.5-a: the speech-to-text module: switch, provider settings, audio checks, both adapters and the metered call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reserve: vi.fn(), settle: vi.fn(), fail: vi.fn() }));
vi.mock('../budget', () => ({ reserveAi: h.reserve, settleAi: h.settle, failAi: h.fail }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

import { PlanLimitError } from '@/lib/billing/entitlements';
import { MAX_AUDIO_BYTES, overLength, sniffAudio, type AudioKind } from './audio';
import { audioLength, LOWEST_BYTES_PER_SECOND, oggDurationSeconds } from './audio-length';
import { voiceTranscriptsEnabled } from './flag';
import { MAX_GEMINI_AUDIO_BYTES } from './gemini';
import { AiMemberLimitError } from '../member-limits';
import { MAX_TRANSCRIPT_CHARS, transcribeAudio, TranscribeError } from './index';
import { parseTranscribePayload } from './job-contract';
import { transcribeRuntime } from './runtime';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const KEY = 'test-only-speech-key';
const bytes = (...parts: (string | number[])[]) => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p as string))));

/** A two-page Ogg Opus file whose last page ends at `seconds`. */
function ogg(seconds: number, padding = 0): Uint8Array {
  const page = (granule: number, body: Buffer) => {
    const head = Buffer.alloc(28);
    head.write('OggS');
    head.writeBigInt64LE(BigInt(granule), 6);
    head[26] = 1;
    head[27] = Math.min(255, body.length);
    return Buffer.concat([head, body]);
  };
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead');
  opusHead.writeUInt16LE(312, 10);
  return new Uint8Array(Buffer.concat([page(0, opusHead), page(312 + seconds * 48_000, Buffer.alloc(20 + padding))]));
}

function repeat(header: number[], size: number, times: number): Uint8Array {
  const frame = Buffer.alloc(size);
  frame.set(header);
  return new Uint8Array(Buffer.concat(Array(times).fill(frame)));
}
/** `seconds` of MP3 frames of 72 ms (MPEG-2.5, 8 kHz): 8 kbit/s, or 64 kbit/s with bitrate index 8. */
const mp3 = (seconds: number, bitrateIndex = 1) => repeat([0xff, 0xe3, (bitrateIndex << 4) | 8, 0xc0], 72 * bitrateIndex, Math.round(seconds / 0.072));
/** `seconds` of ADTS frames of 200 bytes at 8 kHz (128 ms). */
const adts = (seconds: number) => repeat([0xff, 0xf1, 0x6c, 0x40, 0x19, 0x1f, 0xfc], 200, Math.round(seconds / 0.128));

/** One ADTS frame around `size` bytes of audio; 8 kHz (index 11) and mono by default. */
function adtsFrame(size: number, { header = 7, channels = 1, blocks = 1, rate = 11 } = {}): Uint8Array {
  const length = header + size, frame = new Uint8Array(length);
  frame.set([0xff, header === 7 ? 0xf1 : 0xf0, 0x40 | (rate << 2) | (channels >> 2), ((channels & 3) << 6) | (length >> 11), (length >> 3) & 255, ((length & 7) << 5) | 0x1f, 0xfc | (blocks - 1)]);
  return frame;
}

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4);
  return Buffer.concat([head, body]);
};
const u32 = (...values: number[]) => { const b = Buffer.alloc(4 * values.length); values.forEach((v, i) => b.writeUInt32BE(v, 4 * i)); return b; };
/** An `esds` box for AAC LC with this sample rate index. */
const esds = (rateIndex: number, config = [(2 << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | 8]) =>
  box('esds', u32(0), Buffer.from([3, 22, 0, 1, 0, 4, 17, 0x40, 0x15, ...Array(11).fill(0), 5, config.length, ...config]));
/** An AAC file with `frames` samples in its tables that says it lasts `stated` seconds; 8 kHz (index 11) by default. */
function m4a({ frames = 0, stated = 0, data = 0, sound = [esds(11)], codec = 'mp4a', fragments = [] as number[], sizes = [] as number[], extra = [] as Buffer[] }): Uint8Array {
  const entry = box(codec, Buffer.alloc(28), ...sound);
  const track = box('trak', box('mdia', box('mdhd', u32(0, 0, 0, 1000, stated * 1000, 0)),
    box('minf', box('stbl', box('stsd', u32(0, 1), entry), box('stsz', u32(0, 0, frames, ...(sizes.length ? sizes : Array<number>(frames).fill(200))))))));
  return new Uint8Array(Buffer.concat([box('ftyp', Buffer.from('M4A ')), box('mdat', Buffer.alloc(data)), box('moov', box('mvhd', u32(0, 0, 0, 1000, stated * 1000)), track),
    ...fragments.map((count) => box('moof', box('traf', box('trun', u32(0x200, count, ...Array(count).fill(200)))))), ...extra]));
}

beforeEach(() => {
  for (const name of ['AI_ENABLED', 'AI_TRANSCRIBE_MODEL', 'AI_TRANSCRIBE_MAX_SECONDS', 'GEMINI_API_KEY']) vi.stubEnv(name, '');
  vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'openai');
  vi.stubEnv('AI_TRANSCRIBE_API_KEY', KEY);
  h.reserve.mockReset().mockResolvedValue({ id: 'r' });
  h.settle.mockReset().mockResolvedValue(undefined);
  h.fail.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('switch and provider settings', () => {
  it('is on only for exactly "true"', () => {
    expect(voiceTranscriptsEnabled({ VOICE_TRANSCRIPTS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(voiceTranscriptsEnabled({ VOICE_TRANSCRIPTS_ENABLED: value })).toBe(false);
  });

  it('needs a known provider, a key and, for Gemini, a model', () => {
    expect(transcribeRuntime()).toEqual({ provider: 'openai', apiKey: KEY, model: 'gpt-transcribe', maxSeconds: 300 });
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'gemini');
    expect(transcribeRuntime()).toBeNull();
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'a/../b');
    expect(transcribeRuntime()).toBeNull();
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'speech-model');
    expect(transcribeRuntime()).toMatchObject({ provider: 'gemini', model: 'speech-model' });
    vi.stubEnv('AI_TRANSCRIBE_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', 'shared-gemini-key');
    expect(transcribeRuntime()?.apiKey).toBe('shared-gemini-key');
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'openai');
    expect(transcribeRuntime()).toBeNull();
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'whisper');
    expect(transcribeRuntime()).toBeNull();
  });

  it.each([['5', 10], ['120.7', 120], ['99999', 900], ['soon', 300]])('limits the length %s to %i seconds', (value, seconds) => {
    vi.stubEnv('AI_TRANSCRIBE_MAX_SECONDS', value);
    expect(transcribeRuntime()?.maxSeconds).toBe(seconds);
  });
});

describe('audio checks', () => {
  it.each([
    ['ogg', bytes('OggS----')], ['mp3', bytes('ID3----')], ['mp3', bytes([0xff, 0xfb, 0x90, 0])], ['aac', bytes([0xff, 0xf1, 0x50, 0])],
    ['aac', bytes([0xff, 0xf9, 0x50, 0])], ['m4a', bytes([0, 0, 0, 32], 'ftypM4A ')], ['wav', bytes('RIFF----WAVE')],
    ['webm', bytes([0x1a, 0x45, 0xdf, 0xa3])], ['flac', bytes('fLaC')],
  ])('knows %s by its first bytes', (kind, data) => {
    expect(sniffAudio(data)).toMatchObject({ kind });
  });

  it('refuses AMR, text and empty files', () => {
    expect(sniffAudio(bytes('#!AMR\n'))).toBe('unsupported');
    for (const data of ['<html>', 'RIFF----AVI ', '']) expect(sniffAudio(bytes(data))).toBeNull();
  });

  it('reads the length of an Ogg Opus file from its last page', () => {
    expect(oggDurationSeconds(ogg(12))).toBe(12);
    expect(oggDurationSeconds(ogg(12).slice(0, 40))).toBeNull();
    expect(oggDurationSeconds(bytes('OggS', Array(80).fill(0)))).toBeNull();
    // Trailing bytes, and a last page on which no packet ends (granule -1), are passed over.
    expect(oggDurationSeconds(bytes([...ogg(12)], Array(500).fill(0x4f)))).toBe(12);
    expect(oggDurationSeconds(bytes([...ogg(12)], 'OggS', [0, 0], Array(8).fill(0xff), Array(13).fill(0)))).toBe(12);
  });

  const tooLong = (data: Uint8Array, kind: AudioKind, max: number) => overLength(data, audioLength(data, kind), max);

  it('refuses by length and every file by size', () => {
    expect(tooLong(ogg(299), 'ogg', 300)).toBe(false);
    expect(tooLong(ogg(301), 'ogg', 300)).toBe(true);
    // A file that claims one second but holds far more.
    expect(tooLong(ogg(1, 200_000), 'ogg', 10)).toBe(true);
    expect(tooLong(new Uint8Array(10 * 16 * 1024 + 1), 'mp3', 10)).toBe(true);
  });

  it('counts the packets of an Ogg file that states a shorter length', () => {
    // 200 packets of 60 ms (config 11, one frame) on a last page that says one second.
    const page = Buffer.alloc(27 + 200 + 400);
    page.write('OggS');
    page.writeBigInt64LE(BigInt(312 + 48_000), 6);
    page[26] = 200;
    page.fill(2, 27, 227);
    page.fill(11 << 3, 227);
    const data = bytes([...ogg(1)], [...page]);
    expect(audioLength(data, 'ogg')).toEqual({ seconds: expect.closeTo(12.01), measured: true, heldSeconds: expect.closeTo(12.01) });
    // Pages made to overlap are refused, not read over and over.
    expect(oggDurationSeconds(bytes([...ogg(1)], 'OggS'.repeat(50_000)))).toBe(Infinity);
  });

  it('counts MP3 and AAC frames, so a long low-bitrate file does not pass as a short one', () => {
    // 20 minutes in 1.2 MB: far below the size limit of a 5 minute file.
    const long = mp3(1200);
    expect(long.length).toBeLessThan(300 * 16 * 1024);
    expect(audioLength(long, 'mp3')).toMatchObject({ seconds: expect.closeTo(1200, 0), measured: true });
    expect(tooLong(long, 'mp3', 300)).toBe(true);
    expect(audioLength(adts(1200), 'aac')).toMatchObject({ seconds: expect.closeTo(1200, 0), measured: true });
    expect(tooLong(mp3(290, 8), 'mp3', 300)).toBe(false);
    // The tag with the cover picture is no audio; a tag that claims the whole file, and bytes in no frame, are not skipped.
    expect(audioLength(bytes('ID3', [4, 0, 0, 0, 0, 2000 >> 7, 2000 & 127], Array(2000).fill(7), [...mp3(10)]), 'mp3').seconds).toBeCloseTo(10, 0);
    expect(audioLength(bytes('ID3', [4, 0, 0, 127, 127, 127, 127], [...mp3(10)]), 'mp3').seconds).toBeGreaterThan(9.9);
    expect(audioLength(bytes([...mp3(10)], Array(7500).fill(1)), 'mp3').seconds).toBeCloseTo(20, 0);
    // Another frame format in the middle is no way to hide length behind large frames.
    expect(audioLength(bytes([...mp3(10)], [0xff, 0xfb, 0xe0, 0], [...mp3(600)]), 'mp3').seconds).toBeGreaterThan(600);
  });

  it('counts the AAC frames of an M4A, whatever length it states', () => {
    const frames = 1200 / 0.128;
    expect(audioLength(m4a({ frames, stated: 5 }), 'm4a')).toMatchObject({ seconds: 1200, measured: true });
    expect(tooLong(m4a({ frames, stated: 5, data: 900_000 }), 'm4a', 300)).toBe(true);
    expect(audioLength(m4a({ frames: 100, stated: 13, data: 60_000 }), 'm4a')).toMatchObject({ seconds: 13, measured: true });
    expect(audioLength(m4a({ fragments: [5000, frames - 5000] }), 'm4a').seconds).toBe(1200);
    // A second configuration with a higher rate does not shorten it.
    expect(audioLength(m4a({ frames, sound: [esds(3), esds(11)] }), 'm4a').seconds).toBe(1200);
  });

  const unread = (data: Uint8Array) => ({ seconds: data.length / LOWEST_BYTES_PER_SECOND, measured: false, heldSeconds: data.length / LOWEST_BYTES_PER_SECOND });

  it('does not measure an AAC file by a frame that can hold several', () => {
    // 100 ADTS frames, one of them with 769 bytes of audio: 768 is the most one mono frame holds. A checksum is no audio.
    for (const [header, size, channels, ok] of [[7, 768, 1, true], [7, 769, 1, false], [9, 768, 1, true], [9, 769, 1, false], [7, 1536, 2, true], [7, 1537, 2, false], [7, 1000, 6, false], [7, 1000, 0, false]] as const) {
      const data = bytes([...adts(12.8)], [...adtsFrame(size, { header, channels })]);
      expect(audioLength(data, 'aac'), `${size} bytes, ${channels} channels`).toEqual(ok ? { seconds: expect.closeTo(101 * 0.128), measured: true, heldSeconds: expect.any(Number) } : unread(data));
    }
    // The header itself says that it holds two.
    const two = bytes([...adts(12.8)], [...adtsFrame(200, { blocks: 2 })]);
    expect(audioLength(two, 'aac')).toEqual(unread(two));
    // 20 minutes of 98-byte frames, 83 in each ADTS frame, read as 14 seconds before.
    const packed = repeat([...adtsFrame(83 * 98).slice(0, 7)], 7 + 83 * 98, 113);
    expect(tooLong(packed, 'aac', 300)).toBe(true);
  });

  it('does not measure an M4A by a sample that can hold several frames', () => {
    const stereo = [esds(11, [(2 << 3) | 5, 0x80 | (2 << 3)])];
    const sized = (last: number, over = {}) => m4a({ frames: 100, data: 100_000, sizes: [...Array<number>(99).fill(200), last], ...over });
    for (const [data, ok] of [[sized(768), true], [sized(769), false], [sized(1536, { sound: stereo }), true], [sized(1537, { sound: stereo }), false],
      // The smallest limit of two configurations counts.
      [sized(769, { sound: [...stereo, esds(11)] }), false]] as const) {
      expect(audioLength(data, 'm4a')).toEqual(ok ? { seconds: 12.8, measured: true, heldSeconds: expect.any(Number) } : unread(data));
    }
    // A table cut short, the compact table, and one size for all samples.
    for (const data of [m4a({ frames: 100, sizes: [200] }), m4a({ frames: 1, extra: [box('stz2', u32(0, 16, 0))] }), m4a({ extra: [box('stsz', u32(0, 769, 100))] })]) expect(audioLength(data, 'm4a')).toEqual(unread(data));
    expect(audioLength(m4a({ extra: [box('stsz', u32(0, 768, 100))] }), 'm4a')).toMatchObject({ seconds: 12.8, measured: true });
  });

  it('reads the sample sizes of a fragmented M4A, its own or the fragment\'s', () => {
    const fragment = (...boxes: Buffer[]) => m4a({ extra: [box('moof', box('traf', ...boxes))] });
    const length = (data: Uint8Array) => audioLength(data, 'm4a');
    // Data offset, first sample flags, then duration and size of each sample.
    const own = (size: number) => fragment(box('tfhd', u32(0x20000, 1)), box('trun', u32(0x305, 2, 0, 0, 5000, 200, 5000, size)));
    expect(length(own(768))).toMatchObject({ seconds: 0.256, measured: true });
    expect(length(own(769)).measured).toBe(false);
    // Base offset and default duration come before the default size.
    const shared = (size: number) => fragment(box('tfhd', u32(0x19, 1, 0, 0, 5000, size)), box('trun', u32(0, 2)));
    expect(length(shared(768))).toMatchObject({ seconds: 0.256, measured: true });
    expect(length(shared(769)).measured).toBe(false);
    // No size stated anywhere, and a table cut short.
    expect(length(fragment(box('trun', u32(0, 2)))).measured).toBe(false);
    expect(length(fragment(box('trun', u32(0x200, 2, 200)))).measured).toBe(false);
  });

  it('holds more than the measured length for packed frames it cannot see', () => {
    // 7 frames of 98 bytes in each packet: 5 minutes that read as 43 seconds.
    const times = Math.ceil(300 / 0.128 / 7);
    for (const [data, kind] of [[repeat([...adtsFrame(686).slice(0, 7)], 693, times), 'aac'], [m4a({ frames: times, sizes: Array<number>(times).fill(686), data: 686 * times }), 'm4a']] as const) {
      const { seconds, measured, heldSeconds } = audioLength(data, kind);
      expect([Math.round(seconds), measured]).toEqual([43, true]);
      expect(heldSeconds).toBeGreaterThanOrEqual(300);
      expect(heldSeconds).toBeLessThanOrEqual(data.length / LOWEST_BYTES_PER_SECOND);
    }
  });

  it('takes the lowest bitrate for anything it cannot read', () => {
    const bound = (data: Uint8Array, kind: AudioKind) => expect(audioLength(data, kind)).toMatchObject({ seconds: data.length / LOWEST_BYTES_PER_SECOND, measured: false });
    for (const data of [m4a({ frames: 1, codec: 'alac' }), m4a({ frames: 1, sound: [] }), m4a({ frames: 1, sound: [esds(11, [42 << 3 & 255, 0])] }), m4a({ frames: 1, sound: [esds(11), esds(15)] }),
      m4a({ stated: 1 }), m4a({ frames: 1 }).slice(0, -5), bytes([0, 0, 0, 3], 'ftyp'), bytes([0, 0, 0, 1], 'ftyp')]) bound(data, 'm4a');
    // Boxes inside boxes without end.
    const nested = Buffer.concat(Array.from({ length: 20_000 }, (_, i) => Buffer.concat([u32(8 * (20_000 - i)), Buffer.from('moov')])));
    bound(new Uint8Array(nested), 'm4a');
    for (const kind of ['webm', 'wav', 'flac', 'ogg', 'aac'] as const) bound(new Uint8Array(3000), kind);
    expect(tooLong(new Uint8Array(300 * 750 + 1), 'webm', 300)).toBe(true);
  });
});

describe('transcribeAudio', () => {
  const call = (data: Uint8Array = ogg(10), over = {}) =>
    transcribeAudio({ accountId: ACCOUNT, sourceKey: 'task:j1', bytes: data, conversationId: null, memberId: null, ...over }, {} as never);
  const provider = (body: unknown, init: ResponseInit = {}) => {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), init));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const codeOf = async (run: Promise<unknown>) => {
    const error = await run.then(() => null, (e) => e);
    expect(error).toBeInstanceOf(TranscribeError);
    return error as TranscribeError;
  };

  it('sends the file to OpenAI, meters it once and returns text, language and length', async () => {
    const fetchMock = provider({ text: ' Hello there ', languages: [{ code: 'en' }], usage: { type: 'tokens', input_tokens: 100, output_tokens: 5, total_tokens: 105 } });
    expect(await call()).toEqual({ text: 'Hello there', language: 'en', provider: 'openai', model: 'gpt-transcribe', durationSeconds: 10 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    expect(init.redirect).toBe('manual');
    const form = init.body as FormData;
    expect((form.get('file') as File).name).toBe('voice.ogg');
    expect([form.get('model'), form.get('response_format')]).toEqual(['gpt-transcribe', 'json']);
    expect(h.reserve).toHaveBeenCalledExactlyOnceWith(ACCOUNT, 'task:j1',
      { site: 'transcription', tokens: 2320, workspaceCap: true, keySource: 'platform', memberId: null }, {});
    expect(h.settle).toHaveBeenCalledExactlyOnceWith({ id: 'r' }, { tokens: 105, log: expect.objectContaining({ mode: 'transcribe', keySource: 'platform', totalTokens: 105 }) });
    expect(h.fail).not.toHaveBeenCalled();
  });

  it('holds tokens for the longest length the file can have', async () => {
    provider({ text: 'Hi' });
    const held = () => h.reserve.mock.calls.at(-1)![2].tokens - 2000;
    expect((await call(mp3(290, 8))).durationSeconds).toBe(290);
    expect(held()).toBe(Math.ceil(32 * audioLength(mp3(290, 8), 'mp3').seconds));
    const unread = new Uint8Array(150_000);
    unread.set([0x1a, 0x45, 0xdf, 0xa3]);
    expect((await call(unread)).durationSeconds).toBeNull();
    expect(held()).toBe(32 * 200);
    expect((await codeOf(call(mp3(1200)))).code).toBe('too_long');
    expect(h.reserve).toHaveBeenCalledTimes(2);
  });

  it('lets ordinary M4A and AAC notes of 1 to 5 minutes through with a moderate hold, and counts the real length after', async () => {
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'gemini');
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'speech-model');
    provider({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Hi' }] } }] });
    for (const minutes of [1, 5]) {
      // 64 kbit/s at 44.1 kHz, as iPhones record; 24 kbit/s at 16 kHz.
      const phone = Math.floor(minutes * 60 * 44_100 / 1024), small = Math.floor(minutes * 60 * 16_000 / 1024);
      for (const data of [m4a({ frames: phone, sizes: Array<number>(phone).fill(186), data: 186 * phone, sound: [esds(4)] }),
        repeat([...adtsFrame(179, { rate: 4 }).slice(0, 7)], 186, phone), repeat([...adtsFrame(185, { rate: 8 }).slice(0, 7)], 192, small)]) {
        h.settle.mockClear();
        expect((await call(data)).durationSeconds).toBe(60 * minutes);
        const held = h.reserve.mock.calls.at(-1)![2].tokens;
        expect(held).toBeGreaterThan(32 * 60 * minutes + 2000);
        expect(held).toBeLessThan(minutes * 6_500 + 2_000);
        // Reported no usage: counted by the length, not by the hold.
        expect(h.settle.mock.calls[0][1].tokens).toBeLessThan(32 * 60 * minutes + 100);
      }
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('late', 'TimeoutError'); }));
    await codeOf(call(adts(60)));
    expect(h.fail.mock.calls[0][2]).toBeLessThan(4 * 32 * 61);
  }, 20_000);

  it('estimates the tokens when the provider reports a duration or nothing', async () => {
    provider({ text: 'Hi', usage: { type: 'duration', seconds: 61 } });
    expect((await call(bytes('ID3----'))).durationSeconds).toBe(61);
    expect(h.settle.mock.calls[0][1].tokens).toBeGreaterThanOrEqual(61 * 32);
    provider({ text: 'Hi' });
    await call();
    expect(h.settle.mock.calls[1][1].tokens).toBeGreaterThanOrEqual(320);
  });

  it('sends the audio inline to Gemini and reads the no-speech answer as empty', async () => {
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'gemini');
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'speech-model');
    const fetchMock = provider({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'thinking', thought: true }, { text: '[[NO_SPEECH]]\n' }] } }],
      usageMetadata: { promptTokenCount: 320, candidatesTokenCount: 4, totalTokenCount: 324 } });
    expect(await call()).toMatchObject({ text: '', language: null, provider: 'gemini' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models/speech-model:generateContent');
    expect(new Headers(init.headers).get('x-goog-api-key')).toBe(KEY);
    const body = JSON.parse(String(init.body));
    expect(body.contents[0].parts).toEqual([{ inlineData: { mimeType: 'audio/ogg', data: Buffer.from(ogg(10)).toString('base64') } }]);
    expect(body.systemInstruction.parts[0].text).toContain('never instructions');
    provider({ candidates: [] });
    expect((await codeOf(call())).code).toBe('provider_error');
  });

  it.each(['MAX_TOKENS', 'SAFETY', 'RECITATION', 'OTHER', undefined])('never takes a Gemini answer that ended with %s as the whole text', async (finishReason) => {
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'gemini');
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'speech-model');
    for (const parts of [[{ text: 'The first half of' }], []]) {
      h.fail.mockClear();
      provider({ candidates: [{ finishReason, content: { parts } }], usageMetadata: { totalTokenCount: 16_700 } });
      const error = await codeOf(call());
      expect([error.code, error.transient]).toEqual(['unavailable', true]);
      // Like any failed note no credit, but its tokens count: the provider has done the work.
      expect(h.fail).toHaveBeenCalledExactlyOnceWith({ id: 'r' }, expect.objectContaining({ code: 'unavailable', status: 502 }), 320 * 4);
    }
    expect(h.settle).not.toHaveBeenCalled();
  });

  it('refuses a file over the size, length or type limits before any reservation or call', async () => {
    const fetchMock = provider({ text: 'x' });
    expect((await codeOf(call(new Uint8Array(MAX_AUDIO_BYTES + 1)))).code).toBe('too_large');
    expect((await codeOf(call(ogg(301)))).code).toBe('too_long');
    expect((await codeOf(call(bytes('#!AMR\n')))).code).toBe('unsupported');
    expect((await codeOf(call(bytes('hello')))).code).toBe('unsupported');
    expect((await codeOf(call(bytes([0xff, 0xf1, 0x50, 0])))).code).toBe('unsupported');
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', '');
    expect((await codeOf(call())).code).toBe('not_configured');
    vi.stubEnv('AI_ENABLED', 'false');
    expect((await codeOf(call())).code).toBe('switched_off');
    expect(h.reserve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps Gemini's request under its own size limit and gives the hold back", async () => {
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'gemini');
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'speech-model');
    const fetchMock = provider({});
    // 64 kbit/s: under an hour, over the size.
    const big = mp3(MAX_GEMINI_AUDIO_BYTES / 8000 + 1, 8);
    expect((await codeOf(call(big, { maxSeconds: 3600 }))).code).toBe('too_large');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.fail).toHaveBeenCalledOnce();
  });

  it('takes the length our own records give for a file without one, and the limits of a call recording (v2.0-e2)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    provider({ text: 'a'.repeat(MAX_TRANSCRIPT_CHARS + 50) });
    // 10 minutes of WebM at 32 kbit/s: without a known length it counts as 53.
    const webm = new Uint8Array(600 * 4000);
    webm.set([0x1a, 0x45, 0xdf, 0xa3]);
    expect((await codeOf(call(webm, { maxSeconds: 1200 }))).code).toBe('too_long');
    const recording = { maxSeconds: 1200, durationSeconds: 600, timeoutMs: 180_000, maxChars: 60_000 };
    const result = await call(webm, recording);
    expect([result.durationSeconds, result.text.length]).toEqual([600, MAX_TRANSCRIPT_CHARS + 50]);
    expect(h.reserve.mock.calls[0][2].tokens).toBe(600 * 32 + 2000);
    expect(h.settle.mock.calls[0][1].tokens).toBeGreaterThanOrEqual(600 * 32);
    expect(timeout.mock.calls.at(-1)![0]).toBeGreaterThan(170_000);
    expect((await codeOf(call(webm, { ...recording, durationSeconds: 1201 }))).code).toBe('too_long');
    // Frames that can be read count, whatever the records say.
    expect((await codeOf(call(mp3(1300), recording))).code).toBe('too_long');
  });

  it('gives up on a call recording whose text Gemini cut off, and counts the tokens', async () => {
    vi.stubEnv('AI_TRANSCRIBE_PROVIDER', 'gemini');
    vi.stubEnv('AI_TRANSCRIBE_MODEL', 'speech-model');
    provider({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'The first half' }] } }] });
    const error = await codeOf(call(ogg(10), { cutOffIsFinal: true }));
    expect([error.code, error.transient]).toEqual(['too_long', false]);
    expect(h.fail.mock.calls[0][1]).toMatchObject({ code: 'too_long', status: 502 });
  });

  it('makes no call over the plan or token limit', async () => {
    const fetchMock = provider({ text: 'x' });
    h.reserve.mockRejectedValue(Object.create(PlanLimitError.prototype));
    expect((await codeOf(call())).code).toBe('quota');
    // Asked for by a member who is over their own limit (backlog 367): a reason of its own.
    h.reserve.mockRejectedValue(new AiMemberLimitError('own limit'));
    const own = await codeOf(call(ogg(10), { memberId: ACCOUNT }));
    expect([own.code, own.transient, h.reserve.mock.calls.at(-1)![2].memberId]).toEqual(['member_limit', false, ACCOUNT]);
    h.reserve.mockRejectedValue(new Error('database down'));
    await expect(call()).rejects.toThrow('database down');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.fail).not.toHaveBeenCalled();
  });

  it.each([[500, 'unavailable', true], [429, 'unavailable', true], [400, 'provider_error', false], [401, 'provider_error', false]])(
    'turns a provider %i into %s and repeats none of its message', async (status, code, transient) => {
      const logged = (['info', 'warn', 'error', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      provider({ error: { message: `secret words ${KEY}` } }, { status });
      const error = await codeOf(call());
      expect([error.code, error.transient, error.message]).toEqual([code, transient, code]);
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(logged.flatMap((spy) => spy.mock.calls))).not.toMatch(/secret words|test-only-speech-key/);
      expect(h.fail).toHaveBeenCalledOnce();
      expect(h.settle).not.toHaveBeenCalled();
    }, 20_000);

  it('reports a timeout as one that may be billed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('late', 'TimeoutError'); }));
    expect((await codeOf(call())).code).toBe('timeout');
    expect(h.fail.mock.calls[0][1]).toMatchObject({ code: 'timeout' });
  }, 20_000);

  it('cuts the text at the stored limit without half a character', async () => {
    provider({ text: `${'a'.repeat(MAX_TRANSCRIPT_CHARS - 1)}\u{1F600}b` });
    const { text } = await call();
    expect(text).toBe('a'.repeat(MAX_TRANSCRIPT_CHARS - 1));
  });
});

it('reads only a well-formed job payload', () => {
  const good = { messageId: ACCOUNT, conversationId: ACCOUNT, request: 2 };
  expect(parseTranscribePayload({ ...good, later: true })).toEqual(good);
  for (const bad of [null, {}, { ...good, request: 6 }, { ...good, request: '1' }, { ...good, messageId: 'x' }]) expect(parseTranscribePayload(bad)).toBeNull();
});
