import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(), requirePermission: vi.fn(), checkRateLimit: vi.fn(), rewriteDraft: vi.fn(), rewriteAvailability: vi.fn(), translateAvailability: vi.fn(), withTenant: vi.fn(),
  list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (e: Error & { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.requirePermission, can: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit, rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { aiAssistUser: { u: 1 }, aiAssistAccount: { a: 1 }, adminAction: { adm: 1 } },
}));
vi.mock('@/lib/ai/assist/rewrite', async (original) => ({ ...(await original<typeof import('@/lib/ai/assist/rewrite')>()), rewriteDraft: h.rewriteDraft, rewriteAvailability: h.rewriteAvailability }));
vi.mock('@/lib/ai/assist/translate', () => ({ DRAFT_MAX_CHARS: 4000, translateAvailability: h.translateAvailability, translateDraft: vi.fn(), translateIncoming: vi.fn() }));
vi.mock('@/lib/ai/assist/rewrite-prompts', () => ({
  listRewritePrompts: h.list, createRewritePrompt: h.create, updateRewritePrompt: h.update, deleteRewritePrompt: h.remove,
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));

import { GET as offer } from '../translate/route';
import { POST } from './route';
import { GET as listPrompts, POST as addPrompt } from './prompts/route';
import { DELETE as deletePrompt, PATCH as editPrompt } from './prompts/[id]/route';

const ctx = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'admin' };
const CONV = '33333333-3333-4333-8333-333333333333';
const PROMPT = '44444444-4444-4444-8444-444444444444';
const req = (body: unknown) => new Request('https://crm.test/api/ai/assist/rewrite', { method: 'POST', body: JSON.stringify(body) });
const forbidden = () => Object.assign(new Error('no'), { status: 403 });
const good = { conversationId: CONV, action: 'grammar', text: ' helo ' };
const input = { label: 'Remind', instruction: 'As a short reminder' };
const at = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.stubEnv('AI_REWRITE_ENABLED', 'true');
  h.requireRole.mockResolvedValue(ctx);
  h.requirePermission.mockResolvedValue(undefined);
  h.checkRateLimit.mockResolvedValue({ success: true });
  h.withTenant.mockImplementation(async (_c: unknown, fn: (tx: unknown) => unknown) => fn({}));
  h.rewriteDraft.mockResolvedValue({ ok: true, text: 'Hello', guardFlags: [] });
  h.translateAvailability.mockResolvedValue({ ok: true, reason: null, language: 'en' });
  h.rewriteAvailability.mockResolvedValue({ ok: true, reason: null, dictation: true, brand_tone: false, prompts: [] });
  h.list.mockResolvedValue([{ id: PROMPT, position: 0, ...input }]);
  h.create.mockResolvedValue({ ok: true, prompt: { id: PROMPT, position: 0, ...input } });
  h.update.mockResolvedValue({ id: PROMPT, position: 0, ...input });
  h.remove.mockResolvedValue(true);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('POST /api/ai/assist/rewrite', () => {
  it('rewrites the trimmed draft as the caller', async () => {
    const res = await POST(req(good));
    expect(await res.json()).toEqual({ ok: true, text: 'Hello', guardFlags: [] });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(h.requirePermission).toHaveBeenCalledWith(ctx, 'ai.assist');
    expect(h.rewriteDraft).toHaveBeenCalledWith(ctx, CONV, 'grammar', 'helo', undefined);
    await POST(req({ ...good, action: 'custom', promptId: PROMPT }));
    expect(h.rewriteDraft).toHaveBeenLastCalledWith(ctx, CONV, 'custom', 'helo', PROMPT);
  });

  it('refuses a viewer, a restricted member and too many calls', async () => {
    h.requireRole.mockRejectedValueOnce(forbidden());
    expect((await POST(req(good))).status).toBe(403);
    h.requirePermission.mockRejectedValueOnce(forbidden());
    expect((await POST(req(good))).status).toBe(403);
    h.checkRateLimit.mockResolvedValueOnce({ success: false });
    expect((await POST(req(good))).status).toBe(429);
    h.checkRateLimit.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
    expect((await POST(req(good))).status).toBe(429);
    expect(h.rewriteDraft).not.toHaveBeenCalled();
  });

  it.each([null, [], { ...good, conversationId: 'x' }, { ...good, action: 'translate' }, { ...good, action: 'custom' },
    { ...good, action: 'custom', promptId: 'x' }, { ...good, text: '  ' }, { ...good, text: 'x'.repeat(2001) }, { ...good, text: 5 },
  ])('answers 400 to bad input %#', async (body) => {
    expect((await POST(req(body))).status).toBe(400);
    expect(h.rewriteDraft).not.toHaveBeenCalled();
  });

  it("answers 404 to what is not the caller's and explains a refusal", async () => {
    h.rewriteDraft.mockResolvedValueOnce({ ok: false, reason: 'not_found', guardFlags: [] });
    expect((await POST(req(good))).status).toBe(404);
    h.rewriteDraft.mockResolvedValueOnce({ ok: false, reason: 'guard_blocked', guardFlags: ['rewrite_added_link'] });
    const res = await POST(req(good));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, reason: 'guard_blocked', guard_flags: ['rewrite_added_link'] });
  });
});

describe('GET /api/ai/assist/translate', () => {
  it('says what Polish offers the caller', async () => {
    expect(await (await offer()).json()).toEqual({ ok: true, reason: null, language: 'en',
      rewrite: { ok: true, reason: null, dictation: true, brand_tone: false, prompts: [] } });
    expect(h.rewriteAvailability).toHaveBeenCalledWith(ctx);
  });
});

describe('with AI_REWRITE_ENABLED off', () => {
  beforeEach(() => { vi.stubEnv('AI_REWRITE_ENABLED', ''); });

  it('offers nothing and calls nothing', async () => {
    // The translation answer is what it was before Polish.
    expect(await (await offer()).json()).toEqual({ ok: true, reason: null, language: 'en' });
    expect(h.rewriteAvailability).not.toHaveBeenCalled();
    const res = await POST(req(good));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, reason: 'deployment_off' });
    expect(h.rewriteDraft).not.toHaveBeenCalled();
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('hides the prompt routes', async () => {
    for (const res of [await listPrompts(), await addPrompt(req(input)), await editPrompt(req(input), at(PROMPT)), await deletePrompt(req({}), at(PROMPT))])
      expect(res.status).toBe(404);
    expect(h.withTenant).not.toHaveBeenCalled();
  });
});

describe('saved prompt routes', () => {
  const calls = [
    ['list', () => listPrompts()],
    ['add', () => addPrompt(req(input))],
    ['edit', () => editPrompt(req(input), at(PROMPT))],
    ['delete', () => deletePrompt(req({}), at(PROMPT))],
  ] as const;

  it.each(calls)('%s needs an admin with ai.settings', async (_name, call) => {
    expect((await call()).ok).toBe(true);
    expect(h.requireRole).toHaveBeenCalledWith('admin');
    expect(h.requirePermission).toHaveBeenCalledWith(ctx, 'ai.settings');
    h.withTenant.mockClear();
    h.requireRole.mockRejectedValueOnce(forbidden());
    expect((await call()).status).toBe(403);
    h.requirePermission.mockRejectedValueOnce(forbidden());
    expect((await call()).status).toBe(403);
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it.each(calls.slice(1))('%s is rate limited', async (_name, call) => {
    h.checkRateLimit.mockResolvedValueOnce({ success: false });
    expect((await call()).status).toBe(429);
    expect(h.checkRateLimit).toHaveBeenCalledWith(`ai-settings:${ctx.userId}`, { adm: 1 });
    expect(h.withTenant).not.toHaveBeenCalled();
  });

  it('checks the input and explains a full list, a clash and a missing prompt', async () => {
    expect((await addPrompt(req({ label: '' }))).status).toBe(400);
    expect((await editPrompt(req({ label: 'a', instruction: '{{x}}' }), at(PROMPT))).status).toBe(400);
    for (const code of ['limit', 'conflict'] as const) {
      h.create.mockResolvedValueOnce({ ok: false, code });
      const res = await addPrompt(req(input));
      expect([res.status, (await res.json()).code]).toEqual([409, code]);
    }
    expect((await editPrompt(req(input), at('nope'))).status).toBe(404);
    expect((await deletePrompt(req({}), at('nope'))).status).toBe(404);
    h.update.mockResolvedValueOnce(null);
    expect((await editPrompt(req(input), at(PROMPT))).status).toBe(404);
    h.remove.mockResolvedValueOnce(false);
    expect((await deletePrompt(req({}), at(PROMPT))).status).toBe(404);
  });
});
