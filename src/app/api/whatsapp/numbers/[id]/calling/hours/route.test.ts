import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';

// left-a: who may save calling hours, and the answers. The saving itself (RLS, audit, template check) is covered on
// PostgreSQL in src/lib/whatsapp/calling/settings.integration.test.ts.

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ID = '33333333-3333-4333-8333-333333333333';
const USER = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({ role: 'admin', csrfOk: true, rateOk: true, restricted: false, sessions: 0, save: vi.fn() }));

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account');
  const { ForbiddenError: Forbidden } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  const ctx = () => ({ accountId: ACCOUNT, userId: USER, role: h.role, db: {}, account: { id: ACCOUNT, name: 'A' } });
  return {
    toErrorResponse: actual.toErrorResponse,
    getCurrentAccount: async () => ctx(),
    requireRole: async (min: string) => {
      h.sessions++;
      const rank: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 };
      if (rank[h.role] < rank[min]) throw new Forbidden('Insufficient workspace role');
      return ctx();
    },
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { AuthError: Auth } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: USER, accountId: ACCOUNT }),
    assertMutation: async () => { if (!h.csrfOk) throw new Auth('Invalid request origin', 403); },
  };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError: Forbidden } = await vi.importActual<typeof import('@/lib/auth/errors')>('@/lib/auth/errors');
  return { requirePermission: async () => { if (h.restricted) throw new Forbidden('This feature is turned off for your role'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: async () => ({ success: h.rateOk }),
  rateLimitResponse: () => Response.json({ error: 'Too many requests' }, { status: 429 }),
}));
vi.mock('@/lib/whatsapp/calling/call-hours-settings', () => ({ setCallHoursSettings: h.save }));

import { CallHoursError } from '@/lib/whatsapp/calling/call-hours';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { PUT } from './route';

const good = {
  mode: 'custom', week: { mon: [{ start: '09:00', end: '18:00' }] },
  missed_call: { enabled: true, text: 'Sorry we missed you', template_name: null, template_language: null },
};
const put = (body: unknown) => PUT(new Request(`http://localhost/api/whatsapp/numbers/${ID}/calling/hours`, { method: 'PUT', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: ID }) });
const calling = { enabled: true, call_hours: { mode: 'custom', week: good.week }, missed_call: { ...good.missed_call, template_usable: false } };

beforeEach(() => {
  vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', 'true');
  Object.assign(h, { role: 'admin', csrfOk: true, rateOk: true, restricted: false, sessions: 0 });
  h.save.mockReset().mockResolvedValue(calling);
});
afterEach(() => vi.unstubAllEnvs());

describe('calling hours route', () => {
  it('answers 404 while either switch is off, before the session is read', async () => {
    for (const name of ['WHATSAPP_CALL_HOURS_ENABLED', 'WHATSAPP_CALLING_ENABLED']) {
      vi.stubEnv(name, '');
      expect((await put(good)).status).toBe(404);
      vi.stubEnv(name, 'true');
    }
    expect(h.sessions).toBe(0);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('refuses an agent, a request without the mutation origin, a restricted role and too many requests', async () => {
    h.role = 'agent';
    expect((await put(good)).status).toBe(403);
    Object.assign(h, { role: 'admin', csrfOk: false });
    expect((await put(good)).status).toBe(new AuthError('x', 403).status);
    Object.assign(h, { csrfOk: true, restricted: true });
    expect((await put(good)).status).toBe(new ForbiddenError('x').status);
    Object.assign(h, { restricted: false, rateOk: false });
    expect((await put(good)).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('refuses a body that is not exactly the settings', async () => {
    for (const body of [null, {}, { ...good, mode: 'never' }, { ...good, calling_enabled: true }, { ...good, missed_call: { enabled: true } },
      { ...good, missed_call: { ...good.missed_call, text: 'x'.repeat(1025) } }]) expect((await put(body)).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('saves as the signed-in member and answers the new state, uncached', async () => {
    const response = await put(good);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(await response.json()).toEqual({ calling });
    expect(h.save).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, ID, good);
  });

  it('names what is wrong, and hides a number that is not theirs', async () => {
    h.save.mockRejectedValueOnce(new CallHoursError('invalid_hours'));
    const refused = await put(good);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'invalid_hours' });
    h.save.mockRejectedValueOnce(new NoNumberError('not_found'));
    expect((await put(good)).status).toBe(404);
  });
});
