// v1.5-a: the speech-to-text module: switch, provider settings, audio checks, both adapters and the metered call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ reserve: vi.fn(), settle: vi.fn(), fail: vi.fn() }));
vi.mock('../budget', () => ({ reserveAi: h.reserve, settleAi: h.settle, failAi: h.fail }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

import { PlanLimitError } from '@/lib/billing/entitlements';
import { MAX_AUDIO_BYTES, oggDurationSeconds, overLength, sniffAudio } from './audio';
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

  it('measures Ogg by its duration and every file by its size', () => {
    expect(overLength(ogg(299), 'ogg', 300)).toBe(false);
    expect(overLength(ogg(301), 'ogg', 300)).toBe(true);
    // A file that claims one second but holds far more.
    expect(overLength(ogg(1, 200_000), 'ogg', 10)).toBe(true);
    expect(overLength(new Uint8Array(10 * 16 * 1024 + 1), 'mp3', 10)).toBe(true);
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
    const fetchMock = provider({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: '[[NO_SPEECH]]\n' }] } }],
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
    const big = new Uint8Array(MAX_GEMINI_AUDIO_BYTES + 1);
    big.set(bytes('ID3'));
    expect((await codeOf(call(big, { maxSeconds: 3600 }))).code).toBe('too_large');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.fail).toHaveBeenCalledOnce();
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
