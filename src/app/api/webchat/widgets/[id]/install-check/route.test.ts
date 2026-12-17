// GET /api/webchat/widgets/[id]/install-check (v1.2-w4): switch off = 404 before the session; admins and
// owners only; a malformed id is 404; fixed error bodies; private and uncached. Real tenancy and RLS:
// src/lib/webchat/install-check.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', session: vi.fn(), mutation: vi.fn(), tenant: vi.fn(), check: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireSession: h.session,
  resolveSession: async () => null,
  resolveEnrollmentSession: async () => null,
  assertMutation: h.mutation,
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => { h.tenant(ctx); return fn({ tx: true }); },
}));
vi.mock('@/lib/webchat/install-check', () => ({ getInstallCheck: h.check }));

import { GET } from './route';
import { UnauthorizedError } from '@/lib/auth/errors';
import { WebchatError } from '@/lib/webchat/widgets';

const install = { enabled: true, has_domains: true, seen: true, last_seen_at: '2026-12-15T00:00:00.000Z', host: 'shop.example.com', sessions_24h: 2 };
const get = (id = WIDGET) => GET(new Request(`http://localhost/api/webchat/widgets/${id}/install-check`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  h.role = 'admin';
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.check.mockResolvedValue(install);
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/webchat/widgets/[id]/install-check', () => {
  it('answers 404 before reading the session while the switch is off', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.session).not.toHaveBeenCalled();
  });

  it('answers 401 without a session', async () => {
    h.session.mockRejectedValue(new UnauthorizedError());
    expect((await get()).status).toBe(401);
  });

  it.each(['agent', 'viewer'])('refuses a %s with 403', async (role) => {
    h.role = role;
    expect((await get()).status).toBe(403);
    expect(h.check).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed id without a query, and a fixed body for an unknown widget', async () => {
    const malformed = await get('nope');
    expect(malformed.status).toBe(404);
    expect(await malformed.json()).toEqual({ error: 'not_found' });
    expect(h.check).not.toHaveBeenCalled();
    h.check.mockRejectedValue(new WebchatError('not_found'));
    const other = await get();
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: 'not_found' });
  });

  it('returns the check in the caller workspace, private and uncached, without a CSRF check', async () => {
    h.role = 'owner';
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ install });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(h.tenant).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'owner' });
    expect(h.check).toHaveBeenCalledWith({ tx: true }, ACCOUNT, WIDGET);
    expect(h.mutation).not.toHaveBeenCalled();
  });
});
