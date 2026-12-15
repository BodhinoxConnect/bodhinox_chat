// GET /api/broadcasts/[id]/retries: the caller's own campaign only, never cached.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ calls: [] as unknown[][], denied: false, summary: { retried: 3, recovered: 2 } as { retried: number; recovered: number } | null }));
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (h.denied) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    return { accountId: 'acct', userId: 'u-1', role: 'viewer' };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/whatsapp/send-retry-log', () => ({
  campaignRetrySummary: async (...args: unknown[]) => { h.calls.push(args); return h.summary; },
}));

import { GET } from './route';

const ID = '7f9c2a1e-3b4d-4c5e-8f60-123456789abc';
const call = (id: string) => GET(new Request(`http://x/api/broadcasts/${id}/retries`), { params: Promise.resolve({ id }) });

describe('GET /api/broadcasts/[id]/retries', () => {
  beforeEach(() => { h.calls = []; h.denied = false; h.summary = { retried: 3, recovered: 2 }; });

  it('answers the summary for the session tenant, not cached', async () => {
    const res = await call(ID);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ retried: 3, recovered: 2 });
    expect(h.calls).toEqual([[{ accountId: 'acct', userId: 'u-1', role: 'viewer' }, ID]]);
  });

  it('is 404 for a malformed id or a campaign outside the workspace', async () => {
    expect((await call('not-a-uuid')).status).toBe(404);
    expect(h.calls).toEqual([]);
    h.summary = null;
    expect((await call(ID)).status).toBe(404);
  });

  it('reads nothing without a session', async () => {
    h.denied = true;
    expect((await call(ID)).status).toBe(401);
    expect(h.calls).toEqual([]);
  });
});
