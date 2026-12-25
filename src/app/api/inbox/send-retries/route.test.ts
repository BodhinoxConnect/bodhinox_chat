// GET /api/inbox/send-retries: viewers and up, the session tenant only, a valid conversation id, never cached.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ calls: [] as unknown[][], denied: false, rows: [] as unknown[] }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (role: string) => {
    if (h.denied) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    return { accountId: 'acct', userId: 'u-1', role: role === 'viewer' ? 'viewer' : role };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/whatsapp/send-retry-log', () => ({
  listConversationSendRetries: async (...args: unknown[]) => { h.calls.push(args); return h.rows; },
}));

import { GET } from './route';

const ID = '7f9c2a1e-3b4d-4c5e-8f60-123456789abc';
const call = (query: string) => GET(new Request(`http://x/api/inbox/send-retries${query}`));

describe('GET /api/inbox/send-retries', () => {
  beforeEach(() => { h.calls = []; h.denied = false; h.rows = []; });

  it('lists the retries of a conversation for a viewer', async () => {
    h.rows = [{ message_id: null, provider_message_id: 'wamid.1', attempts: 1, outcome: 'sent', reason_code: 'meta_130429' }];
    const res = await call(`?conversation_id=${ID}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ retries: h.rows });
    expect(h.calls).toEqual([[{ accountId: 'acct', userId: 'u-1', role: 'viewer' }, ID]]);
  });

  it('returns nothing for a conversation the member cannot see', async () => {
    const res = await call(`?conversation_id=${ID}`);
    expect(await res.json()).toEqual({ retries: [] });
  });

  it('refuses a missing or malformed conversation id', async () => {
    expect((await call('')).status).toBe(400);
    expect((await call('?conversation_id=1%20OR%201=1')).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it('reads nothing without a session', async () => {
    h.denied = true;
    expect((await call(`?conversation_id=${ID}`)).status).toBe(401);
    expect(h.calls).toEqual([]);
  });
});
