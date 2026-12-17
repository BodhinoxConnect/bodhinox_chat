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
function m4a({ frames = 0, stated = 0, data = 0, sound = [esds(11)], codec = 'mp4a', fragments = [] as number[] }): Uint8Array {
  const entry = box(codec, Buffer.alloc(28), ...sound);
  const track = box('trak', box('mdia', box('mdhd', u32(0, 0, 0, 1000, stated * 1000, 0)),
    box('minf', box('stbl', box('stsd', u32(0, 1), entry), box('stsz', u32(0, 0, frames))))));
  return new Uint8Array(Buffer.concat([box('ftyp', Buffer.from('M4A ')), box('mdat', Buffer.alloc(data)), box('moov', box('mvhd', u32(0, 0, 0, 1000, stated * 1000)), track),
    ...fragments.map((count) => box('moof', box('traf', box('trun', u32(0, count)))))]));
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
    expect(audioLength(data, 'ogg')).toEqual({ seconds: expect.closeTo(12.01), measured: true });
    // Pages made to overlap are refused, not read over and over.
    expect(oggDurationSeconds(bytes([...ogg(1)], 'OggS'.repeat(50_000)))).toBe(Infinity);
  });

  it('counts MP3 and AAC frames, so a long low-bitrate file does not pass as a short one', () => {
    // 20 minutes in 1.2 MB: far below the size limit of a 5 minute file.
    const long = mp3(1200);
    expect(long.length).toBeLessThan(300 * 16 * 1024);
    expect(audioLength(long, 'mp3')).toEqual({ seconds: expect.closeTo(1200, 0), measured: true });
    expect(tooLong(long, 'mp3', 300)).toBe(true);
    expect(audioLength(adts(1200), 'aac')).toEqual({ seconds: expect.closeTo(1200, 0), measured: true });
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
    expect(audioLength(m4a({ frames, stated: 5 }), 'm4a')).toEqual({ seconds: 1200, measured: true });
    expect(tooLong(m4a({ frames, stated: 5, data: 900_000 }), 'm4a', 300)).toBe(true);
    expect(audioLength(m4a({ frames: 100, stated: 13, data: 60_000 }), 'm4a')).toEqual({ seconds: 13, measured: true });
    expect(audioLength(m4a({ fragments: [5000, frames - 5000] }), 'm4a').seconds).toBe(1200);
    // A second configuration with a higher rate does not shorten it.
    expect(audioLength(m4a({ frames, sound: [esds(3), esds(11)] }), 'm4a').seconds).toBe(1200);
  });

  it('takes the lowest bitrate for anything it cannot read', () => {
    const bound = (data: Uint8Array, kind: AudioKind) => expect(audioLength(data, kind)).toEqual({ seconds: data.length / LOWEST_BYTES_PER_SECOND, measured: false });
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
    transcribeAudio({ accountId: ACCOUNT, sourceKey: 'task:j1', bytes: data, conversationId: null, ...over }, {} as never);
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
      { site: 'transcription', tokens: 2320, workspaceCap: true, keySource: 'platform' }, {});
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
