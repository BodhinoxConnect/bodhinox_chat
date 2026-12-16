// GET /api/platform/plan-names: every console role (support included) gets plan ids and names only,
// after the usual checks (404 when the console is off or for a non-admin, 401 signed out, MFA first).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnauthorizedError } from '@/lib/auth/errors';

const ADMIN = 'ops@bodhinox.test';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  configured: true,
  staffRole: null as string | null,
  platformPlans: vi.fn(async () => [
    { id: 'pro', name: 'Pro', sort: 30, currentVersion: 4, features: { broadcasts: true }, limits: { seats: 10 }, subscribers: 12, pinnedOld: 1 },
    { id: 'free', name: 'Free', sort: 10, currentVersion: 1, features: {}, limits: {}, subscribers: 99, pinnedOld: 0 },
  ]),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: async () => {},
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => h.configured,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }));
vi.mock('@/lib/platform/db', () => ({ platformPlans: h.platformPlans, platformStaffRole: async () => h.staffRole }));

import { GET } from './route';

const call = () => GET(new Request('https://crm.test/api/platform/plan-names'));

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  h.configured = true;
  h.session = { userId: 'u1', sessionId: 's1', user: { email: 'support@bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = 'support';
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('GET /api/platform/plan-names', () => {
  it('gives a support admin each plan id and name only, in catalogue order', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ plans: [{ id: 'free', name: 'Free' }, { id: 'pro', name: 'Pro' }] });
  });

  it('stays hidden: 404 when the console is off or for a non-admin, 401 signed out', async () => {
    h.configured = false;
    expect((await call()).status).toBe(404);
    h.configured = true;
    h.staffRole = null;
    expect((await call()).status).toBe(404);
    h.session = null;
    expect((await call()).status).toBe(401);
    expect(h.platformPlans).not.toHaveBeenCalled();
  });

  it('asks for a fresh MFA confirmation before reading anything', async () => {
    h.mfa = { factor: true, mfa_verified_at: null };
    const response = await call();
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('mfa_step_up_required');
    expect(h.platformPlans).not.toHaveBeenCalled();
  });
});
