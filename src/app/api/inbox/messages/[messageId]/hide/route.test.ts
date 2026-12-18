// /api/inbox/messages/[messageId]/hide (v2.4-j): switch, roles, rate limit, id check and result mapping.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const RANK: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 };
const h = vi.hoisted(() => ({
  role: 'agent', limited: false, roleCalls: 0, tenantCalls: 0,
  hide: 'hidden' as string, unhide: 'shown' as string, args: [] as unknown[],
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (min: string) => {
    h.roleCalls += 1;
    if (RANK[h.role] < RANK[min]) throw Object.assign(new Error('Forbidden'), { status: 403 });
    return { accountId: 'acct', userId: 'u-1', role: h.role };
  },
  toErrorResponse: (e: { status?: number }) => new Response(null, { status: e?.status ?? 500 }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: !h.limited, reset: Date.now() + 1000 }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => { h.tenantCalls += 1; return fn({}); },
}));
vi.mock('@/lib/inbox/message-hide', () => ({
  hideMessage: async (...args: unknown[]) => { h.args = args; return h.hide; },
  unhideMessage: async (...args: unknown[]) => { h.args = args; return h.unhide; },
}));

import { DELETE, POST } from './route';

const ID = '11111111-1111-4111-8111-111111111111';
const params = (messageId = ID) => ({ params: Promise.resolve({ messageId }) });
const req = () => new Request('http://localhost/x');

describe('hide route', () => {
  beforeEach(() => {
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    Object.assign(h, { role: 'agent', limited: false, roleCalls: 0, tenantCalls: 0, hide: 'hidden', unhide: 'shown', args: [] });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('answers 404 with the switch off before any role check or database work', async () => {
    vi.stubEnv('HIDE_MESSAGE_ENABLED', '');
    for (const handler of [POST, DELETE]) {
      const res = await handler(req(), params());
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
    }
    expect(h.roleCalls).toBe(0);
    expect(h.tenantCalls).toBe(0);
  });

  it('refuses a viewer hiding and an agent unhiding', async () => {
    h.role = 'viewer';
    expect((await POST(req(), params())).status).toBe(403);
    h.role = 'agent';
    expect((await DELETE(req(), params())).status).toBe(403);
    expect(h.tenantCalls).toBe(0);
  });

  it('answers 400 for an id that is not a UUID and 429 when rate limited', async () => {
    expect((await POST(req(), params('nope'))).status).toBe(400);
    h.role = 'admin';
    expect((await DELETE(req(), params('nope'))).status).toBe(400);
    h.limited = true;
    expect((await POST(req(), params())).status).toBe(429);
    expect(h.tenantCalls).toBe(0);
  });

  it('maps hide results', async () => {
    const res = await POST(req(), params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'hidden' });
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(h.args.slice(1)).toEqual([{ accountId: 'acct', userId: 'u-1', role: 'agent' }, ID]);
    h.hide = 'already';
    expect(await (await POST(req(), params())).json()).toEqual({ status: 'already' });
    h.hide = 'not_found';
    expect((await POST(req(), params())).status).toBe(404);
    h.hide = 'deleted';
    const deleted = await POST(req(), params());
    expect(deleted.status).toBe(409);
    expect(await deleted.json()).toEqual({ reason: 'deleted' });
  });

  it('maps unhide results for admins', async () => {
    h.role = 'admin';
    const res = await DELETE(req(), params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'shown' });
    h.unhide = 'already';
    expect(await (await DELETE(req(), params())).json()).toEqual({ status: 'already' });
    h.unhide = 'not_found';
    expect((await DELETE(req(), params())).status).toBe(404);
  });
});
