import { beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const h = vi.hoisted(() => ({ role: 'viewer', rules: [] as Array<{ id: string; account_id: string }>, roleCalls: 0, queried: [] as string[] }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    h.roleCalls++;
    if (h.role === 'none') throw Object.assign(new Error('Unauthorized'), { status: 401 });
    return { db: {}, accountId: ACCOUNT_A, userId: '0c0c0c0c-0000-4000-8000-00000000000c', role: h.role, account: { id: ACCOUNT_A, name: 'A' } };
  },
  toErrorResponse: (err: { status?: number }) => Response.json({ error: 'no' }, { status: err.status ?? 500 }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: { accountId: string }, op: (tx: unknown) => Promise<unknown>) => op({
    automations: {
      findFirst: async ({ where }: { where: { account_id: string } }) => {
        h.queried.push(where.account_id);
        return h.rules.find((r) => r.account_id === ctx.accountId && r.account_id === where.account_id) ?? null;
      },
    },
  }),
}));

import { GET } from './route';

beforeEach(() => {
  vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
  vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', '');
  h.role = 'viewer';
  h.rules = [];
  h.roleCalls = 0;
  h.queried = [];
});

it('answers enabled:false with no session or database work while the switch is off', async () => {
  vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', '');
  expect(await (await GET()).json()).toEqual({ enabled: false, has_rules: null });
  expect(h.roleCalls).toBe(0);
  expect(h.queried).toEqual([]);
});

it("tells any member whether the caller's own workspace has a rule", async () => {
  expect(await (await GET()).json()).toEqual({ enabled: true, has_rules: false });
  h.rules = [{ id: 'r-b', account_id: '0b0b0b0b-0000-4000-8000-00000000000b' }];
  expect(await (await GET()).json()).toEqual({ enabled: true, has_rules: false });
  h.rules.push({ id: 'r-a', account_id: ACCOUNT_A });
  expect(await (await GET()).json()).toEqual({ enabled: true, has_rules: true });
  expect(new Set(h.queried)).toEqual(new Set([ACCOUNT_A]));
});

it('says that date flows may start days before only while both switches are on (backlog 73)', async () => {
  vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', 'true');
  expect(await (await GET()).json()).toEqual({ enabled: true, has_rules: false, date_days_before: true });
  vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', '');
  expect(await (await GET()).json()).toEqual({ enabled: false, has_rules: null });
});

it('refuses a caller without a session', async () => {
  h.role = 'none';
  expect((await GET()).status).toBe(401);
});
