// GET/PUT /api/account/send-guard (ie-a): off with the switch before the session is read, every member reads, only admins
// and owners save, bodies are validated, saving is rate limited. Real RLS: src/lib/send-guard/guard.integration.test.ts.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', session: vi.fn(), load: vi.fn(), save: vi.fn(), mutation: vi.fn(), resolve: vi.fn(), limit: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session, resolveSession: h.resolve, resolveEnrollmentSession: async () => null, assertMutation: h.mutation,
}));
vi.mock('@/lib/data/server', () => ({
  createClient: async () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.maybeSingle = async () => ({ data: { id: ACCOUNT, name: 'Acme' }, error: null });
      return b;
    },
  }),
}));
vi.mock('@/lib/send-guard/settings', async (original) => ({
  ...(await original<typeof import('@/lib/send-guard/settings')>()), loadSendGuardSettings: h.load, saveSendGuardSettings: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET, PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';
import { SEND_GUARD_DEFAULTS } from '@/lib/send-guard/settings';

const defaults = { quiet_hours_enabled: true, quiet_start: '21:00', quiet_end: '09:00', weekly_marketing_limit: null };
const put = (body: unknown) => PUT(new Request('http://x/api/account/send-guard', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('SEND_GUARD_ENABLED', 'true');
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-13T16:30:00Z') });
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.load.mockResolvedValue({ settings: SEND_GUARD_DEFAULTS, workspaceZone: 'Asia/Kolkata' });
  h.save.mockImplementation(async (_tenant: unknown, settings: unknown) => ({ settings, workspaceZone: 'Asia/Kolkata' }));
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.limit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('/api/account/send-guard', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('SEND_GUARD_ENABLED', value);
    for (const res of [await GET(), await put(defaults)]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
    expect(h.session).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'agent', 'admin'])('lets a %s read as themselves', async (role) => {
    h.role = role;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ settings: defaults, defaults, limits: { weekly_max: 50 }, time_zone: 'Asia/Kolkata', quiet_now: true });
    expect(h.load).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role });
  });

  it.each(['viewer', 'agent'])('refuses a save by a %s', async (role) => {
    h.role = role;
    expect((await put(defaults)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves as the admin and answers the new state', async () => {
    const res = await put({ ...defaults, quiet_end: '08:30', weekly_marketing_limit: 3 });
    expect(res.status).toBe(200);
    expect((await res.json()).settings).toEqual({ ...defaults, quiet_end: '08:30', weekly_marketing_limit: 3 });
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, { ...SEND_GUARD_DEFAULTS, quietEnd: 510, weeklyMarketingLimit: 3 });
  });

  it.each([[null, 'invalid_quiet_hours'], [{ ...defaults, quiet_end: '21:00' }, 'invalid_quiet_hours'], [{ ...defaults, quiet_end: '' }, 'missing_quiet_end'], [{ ...defaults, weekly_marketing_limit: 51 }, 'invalid_limit']])(
    'answers 400 for %j', async (body, code) => {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: code, code });
      expect(h.save).not.toHaveBeenCalled();
    });

  it('limits how often a member saves', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 10, remaining: 0, reset: Date.now() + 1000 });
    expect((await put(defaults)).status).toBe(429);
    expect(h.limit).toHaveBeenCalledWith(`sendGuard:${USER}`, expect.anything());
    expect(h.save).not.toHaveBeenCalled();
  });

  it('is refused by the proxy without the mutation check', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const res = await proxy(new NextRequest('https://crm.test/api/account/send-guard', { method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}' }));
    expect(res.status).toBe(403);
  });
});
