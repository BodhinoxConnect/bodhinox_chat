// GET and PUT /api/ai/usage/members (backlog 367): off without the switch, admins only, and what a PUT may hold.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), read: vi.fn(), write: vi.fn() }));
vi.mock('@/lib/auth/account', async () => {
  const { NextResponse } = await import('next/server');
  return { requireRole: h.requireRole, toErrorResponse: (e: { message: string; status?: number }) => NextResponse.json({ error: e.message }, { status: e.status ?? 500 }) };
});
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: vi.fn(async () => {}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: {} }));
vi.mock('@/lib/ai/member-limits', async (original) => ({ ...(await original<typeof import('@/lib/ai/member-limits')>()), readMemberLimits: h.read, writeMemberLimit: h.write }));

import { MIN_LIMIT } from '@/components/ai/features/features-view';
import { areaOfPath } from '@/lib/auth/route-areas';
import { GET, PUT } from './route';

const MEMBER = '22222222-2222-4222-8222-222222222222';
const view = { default_limit: null, members: [] };
const put = (body: unknown) => PUT(new Request('http://localhost/api/ai/usage/members', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', 'true');
  h.requireRole.mockReset().mockResolvedValue({ accountId: 'a', userId: 'u', role: 'admin' });
  h.read.mockReset().mockResolvedValue(view);
  h.write.mockReset().mockResolvedValue(true);
});

describe('/api/ai/usage/members', () => {
  it.each(['', 'false', '1', 'TRUE'])('is not there while the switch is %j', async (value) => {
    vi.stubEnv('MEMBER_AI_LIMITS_ENABLED', value);
    expect((await GET()).status).toBe(404);
    expect((await put({ user_id: null, monthly_tokens: 1 })).status).toBe(404);
    expect(h.requireRole).not.toHaveBeenCalled();
  });

  it('asks for an admin, and is workspace administration for a custom role', async () => {
    h.requireRole.mockRejectedValue(new ForbiddenError('no'));
    expect((await GET()).status).toBe(403);
    expect((await put({ user_id: MEMBER, monthly_tokens: 1 })).status).toBe(403);
    expect(h.requireRole).toHaveBeenCalledWith('admin');
    expect(h.write).not.toHaveBeenCalled();
    expect(areaOfPath('/api/ai/usage/members')).toBe('own');
    expect(areaOfPath('/api/ai/usage')).toBe('ai');
  });

  it.each([
    null, {}, { user_id: MEMBER }, { monthly_tokens: 5 }, { user_id: 'x', monthly_tokens: 5 }, { user_id: MEMBER, monthly_tokens: 0 }, { user_id: MEMBER, monthly_tokens: -1 },
    { user_id: MEMBER, monthly_tokens: 1.5 }, { user_id: MEMBER, monthly_tokens: '5' }, { user_id: MEMBER, monthly_tokens: 1e13 }, { user_id: MEMBER, monthly_tokens: MIN_LIMIT - 1 }, { user_id: MEMBER, monthly_tokens: 5, account_id: 'b' },
  ])('refuses %j', async (body) => {
    expect((await put(body)).status).toBe(400);
    expect(h.write).not.toHaveBeenCalled();
  });

  it('saves for a member or for everyone, and is 404 for a user who is not a member', async () => {
    const res = await put({ user_id: MEMBER, monthly_tokens: 200_000 });
    expect([res.status, await res.json()]).toEqual([200, view]);
    expect(h.write).toHaveBeenLastCalledWith({}, { accountId: 'a', userId: 'u' }, { userId: MEMBER, tokens: 200_000 });
    await put({ user_id: null, monthly_tokens: null });
    expect(h.write).toHaveBeenLastCalledWith({}, { accountId: 'a', userId: 'u' }, { userId: null, tokens: null });
    h.write.mockResolvedValue(false);
    expect((await put({ user_id: MEMBER, monthly_tokens: MIN_LIMIT })).status).toBe(404);
  });
});
