// Platform AI settings (src/lib/platform/ai.ts) without a database: the console bodies take only the
// exact fields with sane values; a key is reduced to its last 4 characters for display; the runtime
// read decrypts in the server, caches 60 seconds, falls back to the environment only when there is no
// row, treats a disabled row and an unreadable key as "none", and never caches a failed read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';

const h = vi.hoisted(() => ({ rows: [] as unknown[], reads: 0, fail: false }));
vi.mock('@/lib/db/prisma', () => ({
  getPlatformPrisma: () => ({}),
  getWorkerPrisma: () => ({
    $queryRaw: async () => {
      h.reads += 1;
      if (h.fail) throw new Error('connection refused');
      return h.rows;
    },
  }),
}));

import {
  clearPlatformAiCache, keyHint, parsePlatformAiSettings, parsePlatformAiTest, platformAiEnvFallback, platformAiRuntime, storedPlatformAiKey, testPlatformAi,
} from './ai';
import { fakeCalls, resetFakeCalls, setAiTransportForTests, createFakeTransport } from '@/lib/ai/providers/fake';

const KEY = 'sk-test-1234567890abcdWXYZ';
const valid = () => ({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY, status: 'active', keepPreviousHours: 24,
  reason: 'Rotating the platform key' });

beforeEach(() => {
  h.rows = [];
  h.reads = 0;
  h.fail = false;
  clearPlatformAiCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('platform AI bodies', () => {
  it('takes the exact save body and trims it', () => {
    expect(parsePlatformAiSettings({ ...valid(), model: ' gpt-4o-mini ', apiKey: ` ${KEY} ` })).toEqual({
      kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, apiKey: KEY, status: 'active', keepPreviousHours: 24,
      reason: 'Rotating the platform key',
    });
    // No key: keep the stored one.
    expect(parsePlatformAiSettings({ ...valid(), apiKey: '' })?.apiKey).toBeNull();
    expect(parsePlatformAiSettings({ ...valid(), apiKey: undefined })?.apiKey).toBeNull();
  });

  it('refuses unknown fields, bad providers, models, keys, endpoints, hours and short reasons', () => {
    for (const body of [
      null, [], 'x', { ...valid(), adminEmail: 'evil@x.y' }, { ...valid(), kind: 'image' }, { ...valid(), kind: 'embedding', provider: 'anthropic' },
      { ...valid(), provider: 'gemini' }, { ...valid(), model: '' }, { ...valid(), model: 'gpt 4' }, { ...valid(), model: 'x'.repeat(201) },
      { ...valid(), apiKey: 'short' }, { ...valid(), apiKey: 'has space in it' }, { ...valid(), apiKey: 12345678 },
      { ...valid(), baseUrl: 'https://api.openai.com/v1' }, { ...valid(), provider: 'openai_compatible' },
      { ...valid(), provider: 'openai_compatible', baseUrl: 'ftp://x.test' }, { ...valid(), provider: 'openai_compatible', baseUrl: 'https://u:p@x.test/v1' },
      { ...valid(), provider: 'openai_compatible', baseUrl: 'http://example.com/v1' },
      { ...valid(), status: 'paused' }, { ...valid(), keepPreviousHours: 5 }, { ...valid(), keepPreviousHours: '24' }, { ...valid(), reason: 'short' },
      { ...valid(), reason: 'x'.repeat(501) },
    ]) expect(parsePlatformAiSettings(body), JSON.stringify(body)).toBeNull();
  });

  it('keeps an OpenAI-compatible endpoint without its trailing slash', () => {
    expect(parsePlatformAiSettings({ ...valid(), provider: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1/', model: 'openai/gpt-4o-mini' })
      ?.baseUrl).toBe('https://openrouter.ai/api/v1');
  });

  it('takes the test body without status or reason', () => {
    expect(parsePlatformAiTest({ kind: 'embedding', provider: 'openai', model: 'text-embedding-3-small' })).toEqual({
      kind: 'embedding', provider: 'openai', model: 'text-embedding-3-small', baseUrl: null, apiKey: null });
    expect(parsePlatformAiTest({ ...valid() })).toBeNull();
  });

  it('shows only the last 4 characters of a key', () => {
    expect(keyHint(KEY)).toBe('WXYZ');
  });
});

describe('platform AI runtime', () => {
  const row = (over: Record<string, unknown> = {}) => ({ provider: 'openai', model: 'gpt-4o-mini', base_url: null, status: 'active',
    api_key: encrypt(KEY), previous_api_key: null, ...over });

  it('decrypts the stored key in the server and caches it for 60 seconds', async () => {
    h.rows = [row({ previous_api_key: encrypt('sk-old-key-000000') })];
    const now = Date.now();
    const first = await platformAiRuntime('chat', now);
    expect(first).toEqual({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, apiKey: KEY, previousApiKey: 'sk-old-key-000000',
      source: 'console' });
    await platformAiRuntime('chat', now + 59_000);
    expect(h.reads).toBe(1);
    await platformAiRuntime('chat', now + 61_000);
    expect(h.reads).toBe(2);
  });

  it('uses the environment only when there is no row', async () => {
    vi.stubEnv('PLATFORM_AI_EMBEDDING_KEY', 'sk-env-embedding-key');
    vi.stubEnv('PLATFORM_AI_CHAT_KEY', 'sk-env-chat-key-1234');
    expect(await platformAiRuntime('embedding')).toEqual({ kind: 'embedding', provider: 'openai', model: 'text-embedding-3-small', baseUrl: null,
      apiKey: 'sk-env-embedding-key', previousApiKey: null, source: 'env' });
    // Chat has no default model: without PLATFORM_AI_CHAT_MODEL the fallback is off.
    expect(await platformAiRuntime('chat')).toBeNull();
    vi.stubEnv('PLATFORM_AI_CHAT_MODEL', 'gpt-4o-mini');
    clearPlatformAiCache();
    expect((await platformAiRuntime('chat'))?.source).toBe('env');
    expect(platformAiEnvFallback()).toEqual({ chat: true, embedding: true });

    h.rows = [row()];
    clearPlatformAiCache();
    expect((await platformAiRuntime('chat'))?.source).toBe('console');
    // A disabled row means no key, without falling back to the environment.
    h.rows = [row({ status: 'disabled' })];
    clearPlatformAiCache();
    expect(await platformAiRuntime('chat')).toBeNull();
  });

  it('treats an unreadable key as none and does not cache a failed read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.rows = [row({ api_key: 'aa:bb:cc-not-a-real-ciphertext-value' })];
    expect(await platformAiRuntime('chat')).toBeNull();
    expect(log.mock.calls.flat().join(' ')).not.toContain(KEY);

    clearPlatformAiCache();
    h.fail = true;
    expect(await platformAiRuntime('chat')).toBeNull();
    h.fail = false;
    h.rows = [row()];
    expect((await platformAiRuntime('chat'))?.apiKey).toBe(KEY);
  });

  it('hands the stored key to a test only for the same provider and endpoint', async () => {
    h.rows = [row()];
    const t = { kind: 'chat' as const, provider: 'openai' as const, model: 'gpt-4o', baseUrl: null, apiKey: null };
    expect(await storedPlatformAiKey(t)).toBe(KEY);
    expect(await storedPlatformAiKey({ ...t, provider: 'anthropic' })).toBeNull();
    expect(await storedPlatformAiKey({ ...t, provider: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1' })).toBeNull();
  });
});

describe('platform AI test call', () => {
  beforeEach(() => {
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
  });
  afterEach(() => setAiTransportForTests(null));

  it('makes one tiny chat call or one embedding of 1536 numbers', async () => {
    await testPlatformAi({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, apiKey: KEY });
    await testPlatformAi({ kind: 'embedding', provider: 'openai', model: 'text-embedding-3-small', baseUrl: null, apiKey: KEY });
    expect(fakeCalls().map((c) => c.kind)).toEqual(['chat', 'embed']);
  });

  it('refuses an embedding model that does not return 1536 numbers', async () => {
    setAiTransportForTests({ ...createFakeTransport(), embed: async () => [[0.1, 0.2, 0.3]] });
    await expect(testPlatformAi({ kind: 'embedding', provider: 'openai', model: 'text-embedding-3-large', baseUrl: null, apiKey: KEY }))
      .rejects.toMatchObject({ code: 'embedding_dimensions' });
  });

  it('makes no call when AI is turned off on the deployment', async () => {
    vi.stubEnv('AI_ENABLED', 'false');
    await expect(testPlatformAi({ kind: 'embedding', provider: 'openai', model: 'text-embedding-3-small', baseUrl: null, apiKey: KEY }))
      .rejects.toMatchObject({ code: 'ai_disabled' });
    expect(fakeCalls()).toEqual([]);
  });
});
