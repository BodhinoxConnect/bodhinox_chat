// GET/PUT /api/account/consent-policy and GET /api/contacts/[id]/consent/events (v1.1-i): 404 with the switch off
// before the session is read, roles, validation, rate limit. Real RLS: consent-events.integration.test.ts.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', CONTACT = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', requireRole: vi.fn(), read: vi.fn(), save: vi.fn(), list: vi.fn(), limit: vi.fn(), resolve: vi.fn(), mutation: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ resolveSession: h.resolve, resolveEnrollmentSession: async () => null, assertMutation: h.mutation }));
vi.mock('@/lib/auth/account', async () => {
  const { hasMinRole } = await import('@/lib/auth/roles');
  return {
    requireRole: h.requireRole.mockImplementation(async (minimum: Parameters<typeof hasMinRole>[1]) => {
      if (!hasMinRole(h.role as Parameters<typeof hasMinRole>[0], minimum)) throw Object.assign(new Error('role'), { status: 403 });
      return { accountId: ACCOUNT, userId: USER, role: h.role };
    }),
    toErrorResponse: (error: { status?: number }) => Response.json({ error: 'auth' }, { status: error?.status ?? 500 }),
  };
});
vi.mock('@/lib/contacts/consent-events', async (original) => ({
  ...(await original<typeof import('@/lib/contacts/consent-events')>()), readConsentPolicy: h.read, saveConsentPolicy: h.save, listContactConsentEvents: h.list,
}));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));

import { GET as events } from '@/app/api/contacts/[id]/consent/events/route';
import { ForbiddenError } from '@/lib/auth/errors';
import { proxy } from '@/proxy';
import { GET, PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://x/api/account/consent-policy', { method: 'PUT', body: JSON.stringify(body) }));
const history = (id = CONTACT) => events(new Request(`http://x/api/contacts/${id}/consent/events`), { params: Promise.resolve({ id }) });
const policy = { opt_out_blocks: 'marketing_and_utility', policy_version: '2027-01' };
const tenant = (role: string) => expect.objectContaining({ accountId: ACCOUNT, userId: USER, role });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
  h.role = 'admin';
  h.read.mockResolvedValue(policy);
  h.save.mockImplementation(async (_tenant: unknown, value: unknown) => value);
  h.list.mockResolvedValue([]);
  h.limit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
});
afterEach(() => vi.unstubAllEnvs());

describe('consent policy and history routes', () => {
  it.each(['', 'TRUE'])('answer 404 with the switch %j, before the session', async (value) => {
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', value);
    for (const res of [await GET(), await put(policy), await history()]) expect(res.status).toBe(404);
    expect(h.requireRole).not.toHaveBeenCalled();
  });

  it('let a viewer read and only an admin save', async () => {
    h.role = 'viewer';
    const res = await GET();
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual(policy);
    expect(h.read).toHaveBeenCalledWith(tenant('viewer'));
    h.role = 'agent';
    expect((await put(policy)).status).toBe(403);
    expect(h.save).not.toHaveBeenCalled();
    h.role = 'admin';
    expect(await (await put({ ...policy, policy_version: ' 2027-01 ' })).json()).toEqual(policy);
    expect(h.save).toHaveBeenCalledWith(tenant('admin'), policy);
  });

  it('refuse a bad body and too many saves', async () => {
    const bad = await put({ opt_out_blocks: 'nothing' });
    expect([bad.status, (await bad.json()).code]).toEqual([400, 'invalid_policy']);
    h.limit.mockResolvedValueOnce({ success: false, limit: 10, remaining: 0, reset: Date.now() + 1000 });
    expect((await put(policy)).status).toBe(429);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('sit behind the proxy CSRF check for cookie sessions', async () => {
    h.resolve.mockResolvedValue({ userId: USER });
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    const response = await proxy(new NextRequest('https://crm.test/api/account/consent-policy', { method: 'PUT', headers: { cookie: 'bnx_access=jwt' }, body: '{}' }));
    expect(response.status).toBe(403);
  });

  it("give the history to any member, and 404 for an unknown or another workspace's contact", async () => {
    h.role = 'viewer';
    const res = await history();
    expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([200, 'private, no-store', { events: [] }]);
    expect(h.list).toHaveBeenCalledWith(tenant('viewer'), CONTACT);
    h.list.mockResolvedValueOnce(null);
    expect((await history()).status).toBe(404);
    expect((await history('nope')).status).toBe(404);
  });
});
