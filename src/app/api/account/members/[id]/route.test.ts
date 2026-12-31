import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const MEMBER = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({
  role: 'admin',
  target: 'agent' as string | null,
  adminBased: false,
  countFails: false,
  updates: [] as unknown[][],
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (original) => {
  const actual = await original<typeof import('@/lib/auth/account')>();
  return {
    ...actual,
    requireRole: async (min: string) => {
      if (min === 'admin' && !['owner', 'admin'].includes(h.role)) throw new actual.ForbiddenError('Insufficient workspace role');
      return { db: { rpc: h.rpc }, userId: ADMIN, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'Acme' } };
    },
  };
});
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: {} }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) =>
    op({
      $queryRaw: async (sql: TemplateStringsArray) => {
        const text = sql.join('?');
        if (text.includes("base_role='admin'")) return h.adminBased ? [{}] : [];
        if (h.countFails && text.includes('api_keys')) throw new Error('timeout');
        return h.target ? [{ role: h.target, keys: 2 }] : [];
      },
      $executeRaw: async (...args: unknown[]) => {
        h.updates.push(args);
        return 1;
      },
    }),
}));

import { PATCH } from './route';

const patch = (body: unknown, id = MEMBER) =>
  PATCH(new Request('http://localhost/x', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  h.role = 'admin';
  h.target = 'agent';
  h.adminBased = false;
  h.countFails = false;
  h.updates = [];
  h.rpc.mockReset().mockResolvedValue({ data: null, error: null });
});

describe('PATCH mask_phone_numbers', () => {
  it('lets an admin mask and unmask an agent or viewer', async () => {
    const res = await patch({ mask_phone_numbers: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mask_phone_numbers: true });
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toContain(true);
    h.target = 'viewer';
    expect((await patch({ mask_phone_numbers: false })).status).toBe(200);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('refuses masking an owner or admin, unknown members and bad input', async () => {
    h.target = 'admin';
    expect((await patch({ mask_phone_numbers: true })).status).toBe(400);
    h.target = null;
    expect((await patch({ mask_phone_numbers: true })).status).toBe(404);
    expect((await patch({ mask_phone_numbers: true }, 'not-a-uuid')).status).toBe(404);
    expect((await patch({ mask_phone_numbers: 'yes' })).status).toBe(400);
    expect((await patch({ mask_phone_numbers: true, role: 'agent' })).status).toBe(400);
    expect(h.updates).toHaveLength(0);
  });

  it('is admin-only', async () => {
    h.role = 'agent';
    expect((await patch({ mask_phone_numbers: true })).status).toBe(403);
    expect(h.updates).toHaveLength(0);
  });

  it('still changes roles through the RPC, and counts the keys the member made', async () => {
    const res = await patch({ role: 'viewer' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, active_api_keys: 2 });
    expect(h.rpc).toHaveBeenCalledWith('set_member_role', { p_user_id: MEMBER, p_new_role: 'viewer' });
  });

  it('answers a user who is not a member of this workspace (P0002) with 404, other refusals unchanged', async () => {
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0002', message: 'Member not found' } });
    expect((await patch({ role: 'viewer' })).status).toBe(404);
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '22023', message: 'The owner cannot be removed or demoted' } });
    expect((await patch({ role: 'viewer' })).status).toBe(400);
  });
});

describe('PATCH custom_role_id (v3.2-a)', () => {
  const ROLE = '44444444-4444-4444-8444-444444444444';
  afterEach(() => vi.unstubAllEnvs());

  it('answers 200 for a saved change when the keys cannot be counted', async () => {
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    h.countFails = true;
    const given = await patch({ custom_role_id: ROLE });
    expect([given.status, await given.json()]).toEqual([200, { ok: true, custom_role_id: ROLE, role: null, active_api_keys: 0 }]);
    const plain = await patch({ role: 'viewer' });
    expect([plain.status, await plain.json()]).toEqual([200, { ok: true, active_api_keys: 0 }]);
  });

  it('gives the role through the RPC and counts the keys', async () => {
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    const res = await patch({ custom_role_id: ROLE });
    expect(await res.json()).toEqual({ ok: true, custom_role_id: ROLE, role: 'agent', active_api_keys: 2 });
    expect(h.rpc).toHaveBeenCalledWith('set_member_role', { p_user_id: MEMBER, p_custom_role_id: ROLE });
    for (const other of [{ role: 'agent' }, { mask_phone_numbers: true }])
      expect((await patch({ custom_role_id: ROLE, ...other })).status).toBe(400);
  });

  it('is 404 while the switch is off, and tells the refusals apart', async () => {
    expect((await patch({ custom_role_id: ROLE })).status).toBe(404);
    expect(h.rpc).not.toHaveBeenCalled();
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    for (const [code, status] of [['owner_only', 403], ['role_not_found', 404]] as const) {
      h.rpc.mockResolvedValueOnce({ data: null, error: { code, message: 'x' } });
      const res = await patch({ custom_role_id: ROLE });
      expect([res.status, (await res.json()).code]).toEqual([status, code]);
    }
  });

  it('lets only the owner mask a member whose role is based on admin', async () => {
    h.adminBased = true;
    expect((await patch({ mask_phone_numbers: true })).status).toBe(403);
    expect(h.updates).toHaveLength(0);
    h.role = 'owner';
    expect((await patch({ mask_phone_numbers: true })).status).toBe(200);
  });
});
