// POST /api/webchat/widgets/[id]/duplicate (v1.2-w7): switch off = 404 before the session; admins and
// owners only, with Origin + CSRF and the create rate limit. Real tenancy, RLS and plan limits:
// src/lib/webchat/widgets.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', rateOk: true, rateKeys: [] as string[], session: vi.fn(), mutation: vi.fn(), tenant: vi.fn(), duplicate: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session,
  resolveSession: async () => null,
  resolveEnrollmentSession: async () => null,
  assertMutation: h.mutation,
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async (key: string) => { h.rateKeys.push(key); return { success: h.rateOk, limit: 30, remaining: 0, reset: Date.now() + 1000 }; },
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => { h.tenant(ctx); return fn({ tx: true }); },
}));
vi.mock('@/lib/webchat/widgets', async (original) => ({
  ...(await original<typeof import('@/lib/webchat/widgets')>()),
  duplicateWidget: h.duplicate,
}));

import { POST } from './route';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { WebchatError } from '@/lib/webchat/widgets';

const copy = { id: '55555555-5555-4555-8555-555555555555', name: 'Main (2)', enabled: false };
const post = (id = WIDGET) => POST(new Request(`http://localhost/api/webchat/widgets/${id}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  Object.assign(h, { role: 'admin', rateOk: true, rateKeys: [] });
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.mutation.mockResolvedValue(undefined);
  h.duplicate.mockResolvedValue(copy);
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/webchat/widgets/[id]/duplicate', () => {
  it('answers 404 before reading the session while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.session).not.toHaveBeenCalled();
  });

  it('refuses no session (401), no CSRF proof, a non-admin (403) and too many (429) before any write', async () => {
    h.session.mockRejectedValueOnce(new UnauthorizedError());
    expect((await post()).status).toBe(401);
    h.mutation.mockRejectedValueOnce(new ForbiddenError('Invalid CSRF token'));
    expect((await post()).status).toBe(403);
    for (h.role of ['agent', 'viewer']) expect((await post()).status).toBe(403);
    h.role = 'admin';
    h.rateOk = false;
    expect((await post()).status).toBe(429);
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it('answers 201 with the copy, inside the caller\'s workspace', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ widget: copy });
    expect(h.tenant).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' });
    expect(h.duplicate).toHaveBeenCalledWith({ tx: true }, { accountId: ACCOUNT, userId: USER }, WIDGET);
    expect(h.rateKeys).toEqual([`webchat:create:${USER}`]);
  });

  it('maps a malformed or unknown id, the plan limit and no free name', async () => {
    expect((await post('nope')).status).toBe(404);
    expect(h.duplicate).not.toHaveBeenCalled();
    for (const [error, status, code] of [[new WebchatError('not_found'), 404, 'not_found'], [new PlanLimitError('no'), 402, 'plan_limit'],
      [new WebchatError('duplicate_name'), 409, 'duplicate_name']] as const) {
      h.duplicate.mockRejectedValueOnce(error);
      const res = await post();
      expect([res.status, await res.json()]).toEqual([status, { error: code }]);
    }
  });
});
