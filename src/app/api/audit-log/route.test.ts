import { beforeEach, expect, it, vi } from 'vitest';

// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'admin', rows: [] as unknown[], calls: 0, values: undefined as unknown[] | undefined }));

vi.mock('@/lib/auth/session', () => ({ requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }) }));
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
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_t: unknown, fn: (tx: unknown) => unknown) =>
    fn({ $queryRaw: async (q: { values?: unknown[] }) => ((h.values ??= q.values), h.calls++ === 0 ? h.rows : [{ action: 'team.created' }]) }),
}));

import { GET } from './route';

const row = (n: number) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, at_key: `2026-11-02 10:00:0${n}.123456+00`, action: 'team.created',
  user_id: USER, name: 'Asha', resource_id: 'abc', metadata: { members: 2, note: 'customer said hi there' },
  created_at: new Date(`2026-11-02T10:00:0${n}Z`), ip: '2001:db8::1',
});

beforeEach(() => {
  h.role = 'admin';
  h.calls = 0;
  h.values = undefined;
  h.rows = [];
});

it.each(['agent', 'viewer'])('refuses a %s', async (role) => {
  h.role = role;
  expect((await GET(new Request('http://x/api/audit-log'))).status).toBe(403);
});

it('filters by one exact IP address and refuses anything else', async () => {
  expect((await GET(new Request('http://x/api/audit-log?ip=203.0.113.9'))).status).toBe(200);
  expect(h.values).toContain('203.0.113.9');
  const bad = await GET(new Request('http://x/api/audit-log?ip=203.0.113.0/24'));
  expect(bad.status).toBe(400);
  expect((await bad.json()).code).toBe('invalid_query');
});

it('pages newest first and strips free text from metadata', async () => {
  h.rows = [row(3), row(2), row(1)];
  const res = await GET(new Request('http://x/api/audit-log?limit=2'));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.entries).toHaveLength(2);
  expect(body.entries[0]).toEqual({
    id: row(3).id, action: 'team.created', actor: { user_id: USER, name: 'Asha' }, resource_id: 'abc',
    metadata: { members: 2 }, created_at: '2026-11-02T10:00:03.000Z', ip: '2001:db8::1',
  });
  expect(JSON.stringify(body)).not.toContain('customer said');
  expect(body.next_cursor).toBeTruthy();
  expect(body.actions).toEqual(['team.created']);
});

it('rejects a malformed query', async () => {
  expect((await GET(new Request('http://x/api/audit-log?actor=me'))).status).toBe(400);
});

it('answers 402 plan_limit when the plan has no audit log, before reading', async () => {
  const { requirePlanFeature } = await import('@/lib/billing/feature-gate');
  const { PlanLimitError } = await import('@/lib/billing/entitlements');
  vi.mocked(requirePlanFeature).mockRejectedValueOnce(new PlanLimitError('Audit log are not included in the Free plan. Upgrade to use them.'));
  h.rows = [row(1)];
  const res = await GET(new Request('http://x/api/audit-log'));
  expect(res.status).toBe(402);
  expect(vi.mocked(requirePlanFeature)).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: ACCOUNT }), 'audit_log');
  expect(h.calls).toBe(0);
});
