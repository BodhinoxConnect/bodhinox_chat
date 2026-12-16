// GET/PUT /api/account/failure-summary (v1.3-d): off with the switch before the session is read, every member reads,
// only admins and owners save. Real RLS: src/lib/automations/failure-summary.integration.test.ts.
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
vi.mock('@/lib/automations/failure-summary', async (original) => ({
  ...(await original<typeof import('@/lib/automations/failure-summary')>()),
  loadFailureSummary: h.load,
  saveFailureSummary: h.save,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET, PUT } from './route';
import { proxy } from '@/proxy';
import { ForbiddenError } from '@/lib/auth/errors';

const URL_ = 'http://x/api/account/failure-summary';
const put = (body: unknown) => PUT(new Request(URL_, { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', 'true');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.load.mockResolvedValue('weekly');
  h.save.mockImplementation(async (_tenant: unknown, cadence: string) => cadence);
  h.mutation.mockResolvedValue(undefined);
  h.resolve.mockResolvedValue(null);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/account/failure-summary', () => {
  it.each(['', 'TRUE'])('answers 404 with the switch %j, before reading the session', async (value) => {
    vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', value);
    expect((await GET()).status).toBe(404);
    expect((await put({ cadence: 'daily' })).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each([['viewer', false], ['agent', false], ['admin', true], ['owner', true]])('lets a %s read (can manage: %s)', async (role, can_manage) => {
    h.role = role;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ cadence: 'weekly', can_manage });
    expect(h.load).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role });
  });

  it.each(['viewer', 'agent'])('refuses a save by a %s', async (role) => {
    h.role = role;
    expect((await put({ cadence: 'daily' })).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves a known cadence and refuses anything else', async () => {
    const res = await put({ cadence: 'daily' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cadence: 'daily', can_manage: true });
    expect(h.save).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, 'daily');
    h.save.mockClear();
    for (const body of [null, {}, { cadence: 'hourly' }, { cadence: 'daily', instant_events: [] }]) {
      const bad = await put(body);
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: 'invalid_cadence', code: 'invalid_cadence' });
    }
    expect(h.save).not.toHaveBeenCalled();
  });

  it('is rate limited', async () => {
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put({ cadence: 'daily' })).status).toBe(429);
    expect(h.limit).toHaveBeenCalledWith(`failureSummary:${USER}`, expect.anything());
    expect(h.save).not.toHaveBeenCalled();
  });

  it('is behind the proxy’s CSRF and origin check', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const res = await proxy(new NextRequest(URL_, { method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}' }));
    expect(res.status).toBe(403);
  });
});
