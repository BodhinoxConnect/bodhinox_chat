// /api/platform/ai and /api/platform/ai/test: super_admin only (billing and support get 403
// platform_forbidden before anything runs), a verified and recent MFA, the origin/CSRF check on every
// write and test, a test call before a save takes effect, and no key ever in a response.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';
import { AiError } from '@/lib/ai/types';

const KEY = 'sk-live-ZZZZ-secret-value-9876';
const VIEW = { kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', baseUrl: null, status: 'active', keySet: true, keyHint: '9876',
  previousKeyHint: null, previousKeyExpiresAt: null, keyChangedAt: '2026-12-05T00:00:00.000Z', updatedBy: 'staff@bodhinox.test',
  updatedAt: '2026-12-05T00:00:00.000Z' };

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  staffRole: null as string | null,
  assertMutation: vi.fn(async () => {}),
  limited: false,
  list: vi.fn(async (): Promise<unknown[]> => []),
  failures: vi.fn(async (): Promise<unknown[]> => []),
  save: vi.fn(async (): Promise<unknown> => ({ changed: true, settings: {} })),
  stored: vi.fn(async (): Promise<string | null> => null),
  probe: vi.fn(async () => {}),
  count: vi.fn(async (): Promise<number> => 0),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: h.assertMutation,
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => true,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
  getPlatformPrisma: () => ({}),
  getWorkerPrisma: () => ({}),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: (key: string) => ({ success: !(h.limited && key.startsWith('platform:ai-test:')) }) }));
vi.mock('@/lib/platform/db', () => ({ platformStaffRole: async () => h.staffRole, platformDbError: (e: unknown) => { throw e; } }));
vi.mock('@/lib/platform/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/ai')>();
  return { ...actual, listPlatformAiSettings: h.list, listPlatformChatFailures: h.failures, savePlatformAiSettings: h.save, storedPlatformAiKey: h.stored, testPlatformAi: h.probe,
    embeddingReindexCount: h.count };
});

import { GET, PUT } from './route';
import { POST as TEST } from './test/route';
import { GET as REINDEX } from './reindex/route';

const url = 'https://crm.test/api/platform/ai';
const body = (over: Record<string, unknown> = {}) => ({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY, status: 'active',
  keepPreviousHours: 24, reason: 'Rotating the platform key', ...over });
const put = (b: unknown) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(b) }));
const test = (b: unknown) => TEST(new Request(`${url}/test`, { method: 'POST', body: JSON.stringify(b) }));
const reached = () => h.list.mock.calls.length + h.save.mock.calls.length + h.stored.mock.calls.length + h.probe.mock.calls.length
  + h.count.mock.calls.length;

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@bodhinox.test');
  h.session = { userId: 'u1', sessionId: 's1', accountId: 'acc', user: { email: 'staff@bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = 'super_admin';
  h.limited = false;
  h.list.mockResolvedValue([VIEW]);
  h.save.mockResolvedValue({ changed: true, settings: VIEW });
  h.stored.mockResolvedValue(null);
  h.probe.mockResolvedValue(undefined);
  h.count.mockResolvedValue(0);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('platform AI routes', () => {
  it('lists the settings and whether the environment holds a key, never a key', async () => {
    vi.stubEnv('PLATFORM_AI_EMBEDDING_KEY', KEY);
    const res = await GET(new Request(url));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ settings: [VIEW], envFallback: { chat: false, embedding: true }, chatFailures: [] });
    expect(text).not.toContain(KEY);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('lists failed Bodhinox AI chat calls by workspace, day and reason code only', async () => {
    const row = { accountId: 'a1', workspaceName: 'Acme', day: '2027-01-15', code: 'invalid_key', failures: 3, firstAt: 'x', lastAt: 'y' };
    h.failures.mockResolvedValueOnce([row]);
    const body = await (await GET(new Request(url))).json();
    expect(body.chatFailures).toEqual([row]);
    expect(Object.keys(body.chatFailures[0]).sort()).toEqual(['accountId', 'code', 'day', 'failures', 'firstAt', 'lastAt', 'workspaceName']);
  });

  it('tests the new key, then saves with the session admin; the response carries no key', async () => {
    const res = await put(body());
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(KEY);
    expect(h.probe).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chat', model: 'gpt-4o-mini', apiKey: KEY }));
    expect(h.save).toHaveBeenCalledWith(expect.objectContaining({ email: 'staff@bodhinox.test', role: 'super_admin' }),
      expect.objectContaining({ apiKey: KEY, keepPreviousHours: 24, status: 'active' }));
    expect(h.probe.mock.invocationCallOrder[0]).toBeLessThan(h.save.mock.invocationCallOrder[0]);
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
  });

  it('saves nothing when the test call fails, and passes on only a fixed reason code', async () => {
    h.probe.mockRejectedValueOnce(new AiError(`OpenAI rejected the key ${KEY}`, { code: 'invalid_key', status: 401 }));
    const res = await put(body());
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'ai_test_invalid_key', code: 'ai_test_invalid_key' });
    expect(text).not.toContain(KEY);
    expect(h.save).not.toHaveBeenCalled();

    h.probe.mockRejectedValueOnce(new AiError('odd', { code: 'something_else' }));
    expect(await (await put(body())).json()).toMatchObject({ code: 'ai_test_failed' });
  });

  it('tests a model change with the stored key, and refuses when there is none for that endpoint', async () => {
    h.stored.mockResolvedValueOnce('sk-stored-key-000');
    expect((await put(body({ apiKey: null, model: 'gpt-4o' }))).status).toBe(200);
    expect(h.probe).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'sk-stored-key-000', model: 'gpt-4o' }));
    expect(h.save).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ apiKey: null }));

    h.save.mockClear();
    h.probe.mockClear();
    const res = await put(body({ apiKey: null, provider: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o' }));
    expect(await res.json()).toMatchObject({ code: 'ai_key_required' });
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('turns a kind off without a test call', async () => {
    expect((await put(body({ apiKey: null, status: 'disabled' }))).status).toBe(200);
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: 'disabled' }));
  });

  it('takes only the exact body', async () => {
    for (const b of [body({ adminEmail: 'evil@x.y' }), body({ reason: 'short' }), body({ keepPreviousHours: 1000 }), body({ provider: 'gemini' })]) {
      expect((await put(b)).status).toBe(400);
    }
    expect((await test({ ...body() })).status).toBe(400);
    expect(reached()).toBe(0);
  });

  it('test: one call with the typed key, saving nothing; limited to 10 a minute', async () => {
    const res = await test({ kind: 'embedding', provider: 'openai', model: 'text-embedding-3-small', apiKey: KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.save).not.toHaveBeenCalled();
    h.limited = true;
    expect((await test({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY })).status).toBe(429);
    expect(h.probe).toHaveBeenCalledTimes(1);
  });

  it('refuses billing and support staff with platform_forbidden before anything runs', async () => {
    for (const role of ['billing', 'support']) {
      h.staffRole = role;
      for (const res of [await GET(new Request(url)), await put(body()), await test({ kind: 'chat', provider: 'openai', model: 'm', apiKey: KEY })]) {
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe('platform_forbidden');
      }
    }
    expect(reached()).toBe(0);
  });

  it('refuses without a two-step factor or a recent confirmation, and hides the console from everyone else', async () => {
    h.mfa = { factor: false, mfa_verified_at: null };
    expect(await (await put(body())).json()).toMatchObject({ code: 'mfa_enrollment_required' });
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    const stale = await put(body());
    expect(stale.status).toBe(403);
    expect((await stale.json()).code).toBe('mfa_step_up_required');
    expect((await GET(new Request(url))).status).toBe(403);
    h.staffRole = null;
    h.mfa = { factor: true, mfa_verified_at: new Date() };
    expect((await GET(new Request(url))).status).toBe(404);
    h.session = null;
    expect((await GET(new Request(url))).status).toBe(401);
    expect(reached()).toBe(0);
  });

  it('refuses a save or a test that fails the origin/CSRF check', async () => {
    h.assertMutation.mockRejectedValue(new ForbiddenError());
    expect((await put(body())).status).toBe(403);
    expect((await test({ kind: 'chat', provider: 'openai', model: 'gpt-4o-mini', apiKey: KEY })).status).toBe(403);
    expect(reached()).toBe(0);
    h.assertMutation.mockReset();
  });
});

describe('embedding model change (managed AI PR 4)', () => {
  const embedding = (over: Record<string, unknown> = {}) => body({ kind: 'embedding', model: 'acme-embed-2', ...over });

  it('needs the model name typed to confirm when workspaces would be re-indexed, before any test call', async () => {
    h.count.mockResolvedValue(3);
    for (const b of [embedding(), embedding({ confirm: 'yes' }), embedding({ confirm: 'text-embedding-3-small' })]) {
      const res = await put(b);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'reindex_confirmation_required', code: 'reindex_confirmation_required' });
    }
    expect(h.count).toHaveBeenCalledWith('acme-embed-2');
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();

    h.save.mockResolvedValueOnce({ changed: true, settings: { ...VIEW, kind: 'embedding' }, reindexQueued: 3 });
    const res = await put(embedding({ confirm: ' acme-embed-2 ' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reindexQueued: 3 });
    expect(h.save).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ confirm: expect.anything() }));
  });

  it('needs no confirmation when nothing would be re-indexed, nor to turn embeddings off', async () => {
    expect((await put(embedding())).status).toBe(200);
    h.count.mockResolvedValue(5);
    expect((await put(embedding({ status: 'disabled', apiKey: null }))).status).toBe(200);
    expect(h.save).toHaveBeenCalledTimes(2);
  });

  it('refuses a confirmed model change without super_admin, a recent MFA or the CSRF check, before counting', async () => {
    h.count.mockResolvedValue(3);
    const confirmed = embedding({ confirm: 'acme-embed-2' });
    for (const role of ['billing', 'support']) {
      h.staffRole = role;
      expect((await put(confirmed)).status).toBe(403);
    }
    h.staffRole = 'super_admin';
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    expect(await (await put(confirmed)).json()).toMatchObject({ code: 'mfa_step_up_required' });
    h.mfa = { factor: true, mfa_verified_at: new Date() };
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError());
    expect((await put(confirmed)).status).toBe(403);
    expect(reached()).toBe(0);
    expect((await put({ ...confirmed, confirm: 42 })).status).toBe(400);
    expect(reached()).toBe(0);
  });

  it('previews how many workspaces a model re-indexes: a count only, super_admin only', async () => {
    h.count.mockResolvedValue(7);
    const res = await REINDEX(new Request(`${url}/reindex?model=acme-embed-2`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaces: 7 });
    expect((await REINDEX(new Request(`${url}/reindex?model=bad%20model`))).status).toBe(400);
    h.staffRole = 'support';
    expect((await REINDEX(new Request(`${url}/reindex?model=acme-embed-2`))).status).toBe(403);
    h.staffRole = null;
    expect((await REINDEX(new Request(`${url}/reindex?model=acme-embed-2`))).status).toBe(404);
    expect(h.count).toHaveBeenCalledTimes(1);
  });
});
