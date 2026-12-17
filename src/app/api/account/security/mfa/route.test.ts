// /api/account/security/mfa (v1.4-q). Real RLS and the rules themselves: src/lib/auth/mfa-enforcement.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'owner', method: 'totp' as 'totp' | 'email' | null, rule: { requireMfa: false, allowEmail: true, graceEndsAt: null as string | null },
  session: vi.fn(), mutation: vi.fn(), save: vi.fn(), limit: vi.fn(), check: vi.fn(), send: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: () => ({ $transaction: (fn: (tx: unknown) => unknown) => fn({}) }) }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, resolveEnrollmentSession: vi.fn(), assertMutation: h.mutation }));
vi.mock('@/lib/auth/service', async (original) => ({ ...(await original<typeof import('@/lib/auth/service')>()), enforceAuthRateLimit: vi.fn() }));
vi.mock('@/lib/auth/mfa', async (original) => ({ ...(await original<typeof import('@/lib/auth/mfa')>()), checkMfa: h.check, sendCodeForError: h.send }));
vi.mock('@/lib/auth/mfa-policy', async (original) => ({ ...(await original<typeof import('@/lib/auth/mfa-policy')>()),
  loadMfaRule: async () => h.rule, saveMfaRule: h.save, verifiedMethod: async () => h.method, listMemberMfa: async () => [] }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { GET, PUT } from './route';

const url = 'https://crm.test/api/account/security/mfa';
const get = () => GET(new Request(url));
const put = (body: unknown) => PUT(new Request(url, { method: 'PUT', body: JSON.stringify(body) }));
const ON = { requireMfa: true, allowEmail: true };
const code = async (response: Response) => [response.status, (await response.json()).error?.code];
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
  h.role = 'owner';
  h.method = 'totp';
  h.rule = { requireMfa: false, allowEmail: true, graceEndsAt: null };
  h.session.mockImplementation(async () => ({ userId: 'u', accountId: 'a', sessionId: 's', role: h.role }));
  h.mutation.mockResolvedValue(undefined);
  h.check.mockResolvedValue(true);
  h.limit.mockResolvedValue({ success: true, limit: 30, remaining: 29, reset: 0 });
  h.save.mockImplementation(async (_tenant, rule) => ({ ...rule, graceEndsAt: null }));
});
afterEach(() => vi.unstubAllEnvs());

describe('two-step login for the team', () => {
  it('is 404 with the switch off, before the session is read', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect((await put(ON)).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });
  it.each([['viewer', 403, 403], ['agent', 403, 403], ['admin', 200, 403], ['owner', 200, 200]])('%s: read %i, save %i', async (role, read, save) => {
    h.role = role;
    expect((await get()).status).toBe(read);
    expect((await put(ON)).status).toBe(save);
    expect(h.save).toHaveBeenCalledTimes(save === 200 ? 1 : 0);
  });
  it('needs the owner to meet the rule first', async () => {
    h.method = null;
    expect(await code(await put(ON))).toEqual([409, 'owner_mfa_required']);
    h.method = 'email';
    expect(await code(await put({ requireMfa: true, allowEmail: false }))).toEqual([409, 'owner_mfa_required']);
    expect(h.save).not.toHaveBeenCalled();
    expect((await put(ON)).status).toBe(200);
    expect(h.check).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledWith({ accountId: 'a', userId: 'u', role: 'owner' }, ON, false);
  });
  it('checks the owner’s code before a looser rule, and emails one when it is missing', async () => {
    h.rule = { ...ON, graceEndsAt: null };
    const off = { requireMfa: false, allowEmail: true };
    const missing = new AuthError('Enter your authenticator or recovery code', 401, 'mfa_required');
    h.check.mockRejectedValueOnce(missing);
    expect(await code(await put(off))).toEqual([401, 'mfa_required']);
    expect(h.send).toHaveBeenCalledWith(missing, 'a');
    expect(h.save).not.toHaveBeenCalled();
    expect((await put({ ...off, mfaCode: '123456' })).status).toBe(200);
    expect(h.check).toHaveBeenLastCalledWith({}, 'u', '123456');
    expect(h.save).toHaveBeenCalledWith(expect.anything(), off, true);
  });
  it('checks CSRF, the body and the rate limit first', async () => {
    for (const body of [{}, { requireMfa: true }, { ...ON, extra: 1 }, { ...ON, mfaCode: '' }]) expect((await put(body)).status).toBe(400);
    h.limit.mockResolvedValue({ success: false, limit: 30, remaining: 0, reset: Date.now() + 1000 });
    expect((await put(ON)).status).toBe(429);
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    expect((await put(ON)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
  });
});
