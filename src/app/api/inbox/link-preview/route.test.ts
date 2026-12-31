// POST /api/inbox/link-preview (feature 241): switch, role, rate limits and the one empty answer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'agent', roleCalls: 0, limited: '', limits: [] as unknown[][], load: vi.fn() }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (min: string) => {
    h.roleCalls += 1;
    if (min !== 'agent' || h.role === 'viewer') throw Object.assign(new Error('Forbidden'), { status: 403 });
    return { accountId: 'acct', userId: 'u-1', role: h.role };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async (key: string, options: unknown) => { h.limits.push([key, options]); return { success: key !== h.limited, reset: 0 }; },
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/inbox/link-preview', () => ({ loadLinkPreview: h.load }));

import { POST } from './route';

const post = (body: string) => POST(new Request('http://localhost/api/inbox/link-preview', { method: 'POST', body }));
const LINK = JSON.stringify({ url: 'https://example.com/' });

describe('link preview route', () => {
  beforeEach(() => {
    vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', 'true');
    Object.assign(h, { role: 'agent', roleCalls: 0, limited: '', limits: [] });
    h.load.mockReset().mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('answers 404 unless the switch is exactly true, before any other work', async () => {
    for (const value of ['', '1', 'TRUE']) {
      vi.stubEnv('INBOX_COMPOSER_TOOLS_ENABLED', value);
      const res = await post(LINK);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(h.roleCalls).toBe(0);
  });

  it('refuses a viewer before a page is read', async () => {
    h.role = 'viewer';
    expect((await post(LINK)).status).toBe(403);
    expect(h.load).not.toHaveBeenCalled();
  });

  it('allows 30 a minute per member and 120 per workspace', async () => {
    await post(LINK);
    expect(h.limits).toEqual([
      ['linkPreview:acct:u-1', { limit: 30, windowMs: 60_000 }], ['linkPreviewAccount:acct', { limit: 120, windowMs: 60_000 }]]);
    h.load.mockClear();
    for (h.limited of ['linkPreview:acct:u-1', 'linkPreviewAccount:acct']) expect((await post(LINK)).status).toBe(429);
    expect(h.load).not.toHaveBeenCalled();
  });

  it('returns the preview, never cached', async () => {
    const preview = { site: 'example.com', title: 'T', description: null, image: null };
    h.load.mockResolvedValue(preview);
    const res = await post(LINK);
    expect(h.load).toHaveBeenCalledWith('https://example.com/');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.json()).toEqual({ preview });
  });

  it('gives the same answer for a broken body as for a page that could not be read', async () => {
    const answers = [];
    for (const body of [LINK, '', 'nope', 'null', '[]', '{}', '{"url":5}']) {
      const res = await post(body);
      answers.push([res.status, await res.text()]);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify([200, '{"preview":null}'])]));
  });
});
