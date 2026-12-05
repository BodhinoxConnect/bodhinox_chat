// GET /api/announcements and POST /api/announcements/:id/dismiss: the signed-in member's own workspace
// and user only (from the session, never the request), private no-store answers, 404 when nothing was
// hidden, and the session's errors as they are.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

const ID = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({
  ctx: null as null | { userId: string; accountId: string; role: string },
  list: vi.fn(async () => [{ id: 'x', title: 'Hello', body: null, link: null, dismissible: true }]),
  dismiss: vi.fn(async () => true),
  limited: false,
}));

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (!h.ctx) throw new UnauthorizedError();
    return h.ctx;
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e.status ?? 500 }),
}));
vi.mock('@/lib/announcements/workspace', () => ({ workspaceAnnouncements: h.list, dismissAnnouncement: h.dismiss }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: !h.limited }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
  RATE_LIMITS: { adminAction: {} },
}));

import { GET } from './route';
import { POST } from './[id]/dismiss/route';

const dismiss = (id: string) => POST(new Request(`https://crm.test/api/announcements/${id}/dismiss`, { method: 'POST' }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  h.ctx = { userId: 'u1', accountId: 'acc1', role: 'viewer' };
  h.limited = false;
});

describe('workspace announcements routes', () => {
  it('reads as the session member and answers private, no-store', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(h.list).toHaveBeenCalledWith({ accountId: 'acc1', userId: 'u1', role: 'viewer' });
    expect((await response.json()).announcements).toHaveLength(1);
  });

  it('dismisses for the session member only; 404 when nothing was hidden', async () => {
    expect((await dismiss(ID.toUpperCase())).status).toBe(200);
    expect(h.dismiss).toHaveBeenCalledWith({ accountId: 'acc1', userId: 'u1', role: 'viewer' }, ID);
    h.dismiss.mockResolvedValueOnce(false);
    expect((await dismiss(ID)).status).toBe(404);
  });

  it('needs a session and respects the rate limit', async () => {
    h.limited = true;
    expect((await dismiss(ID)).status).toBe(429);
    h.ctx = null;
    expect((await GET()).status).toBe(401);
    expect((await dismiss(ID)).status).toBe(401);
    expect(h.dismiss).not.toHaveBeenCalled();
  });
});
