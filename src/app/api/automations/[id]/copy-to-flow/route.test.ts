import { beforeEach, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const RULE = '0f0f0f0f-0000-4000-8000-000000000001';
const RULE_B = '0f0f0f0f-0000-4000-8000-000000000002';
const ACCOUNT_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const ACCOUNT_B = '0b0b0b0b-0000-4000-8000-00000000000b';
const REQ = '0e0e0e0e-0000-4000-8000-000000000001';

const h = vi.hoisted(() => ({
  role: 'agent',
  automations: [] as Row[],
  steps: [] as Row[],
  flows: [] as Row[],
  nodes: [] as Row[],
  writes: [] as string[],
  secrets: new Set<string>(),
  limited: false,
  roleCalls: 0,
  raceOnce: false,
}));
vi.mock('@/lib/workspace/attributes', () => ({ secretAttributeKeys: async () => h.secrets }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: async () => ({ success: !h.limited, remaining: 0, reset: Date.now() + 1000, limit: 20 }),
  rateLimitResponse: () => Response.json({ error: 'Too many' }, { status: 429 }),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (minimum: string) => {
    h.roleCalls++;
    const rank: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 };
    if (rank[h.role] < rank[minimum]) throw Object.assign(new Error('Insufficient workspace role'), { status: 403 });
    return { db: {}, accountId: ACCOUNT_A, userId: '0c0c0c0c-0000-4000-8000-00000000000c', role: h.role, account: { id: ACCOUNT_A, name: 'A' } };
  },
  toErrorResponse: (err: { status?: number }) => Response.json({ error: 'Forbidden' }, { status: err.status ?? 500 }),
}));
// withTenant: one transaction over in-memory tables scoped to the caller's account; a throw rolls back.
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: { accountId: string }, op: (tx: unknown) => Promise<unknown>) => {
    const saved = { flows: [...h.flows], nodes: [...h.nodes] };
    const own = (row: Row) => row.account_id === ctx.accountId;
    const tx = {
      automations: {
        findFirst: async ({ where }: { where: Row }) =>
          h.automations.find((r) => own(r) && r.id === where.id && r.account_id === where.account_id) ?? null,
      },
      automation_steps: {
        findMany: async ({ where }: { where: Row }) =>
          h.steps.filter((s) => own(s) && s.automation_id === where.automation_id && s.account_id === where.account_id),
      },
      flows: {
        findFirst: async ({ where }: { where: Row }) =>
          h.flows.find((f) => own(f) && f.id === where.id && f.account_id === where.account_id) ?? null,
        create: async ({ data }: { data: Row }) => {
          h.writes.push('flows:create');
          if (h.raceOnce) {
            // Another request with the same id committed first.
            h.raceOnce = false;
            saved.flows.push({ ...data });
            throw Object.assign(new Error('unique'), { code: 'P2002' });
          }
          if (h.flows.some((f) => f.id === data.id)) throw Object.assign(new Error('unique'), { code: 'P2002' });
          h.flows.push({ ...data });
          return { id: data.id, name: data.name, status: data.status, channel_scope: data.channel_scope };
        },
      },
      flow_nodes: {
        createMany: async ({ data }: { data: Row[] }) => {
          h.writes.push('flow_nodes:createMany');
          h.nodes.push(...data);
          return { count: data.length };
        },
      },
    };
    try {
      return await op(tx);
    } catch (err) {
      h.flows = saved.flows;
      h.nodes = saved.nodes;
      throw err;
    }
  },
}));

import { POST } from './route';

const call = (body: unknown, id = RULE) =>
  POST(new Request('http://localhost/', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const ruleA = { id: RULE, account_id: ACCOUNT_A, name: 'Welcome', trigger_type: 'keyword_match', trigger_config: { keywords: ['hi'] },
  channel: 'whatsapp', is_active: true };

beforeEach(() => {
  vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
  h.role = 'agent';
  h.automations = [structuredClone(ruleA),
    { id: RULE_B, account_id: ACCOUNT_B, name: 'B rule', trigger_type: 'keyword_match', trigger_config: { keywords: ['b'] }, channel: 'whatsapp', is_active: true }];
  h.steps = [
    { id: 's1', automation_id: RULE, account_id: ACCOUNT_A, parent_step_id: null, branch: null, step_type: 'send_message', step_config: { text: 'Hello' }, position: 0 },
    { id: 's2', automation_id: RULE, account_id: ACCOUNT_A, parent_step_id: null, branch: null, step_type: 'add_tag', step_config: { tag_id: '11111111-1111-4111-8111-111111111111' }, position: 1 },
    { id: 'sb', automation_id: RULE_B, account_id: ACCOUNT_B, parent_step_id: null, branch: null, step_type: 'send_message', step_config: { text: 'B' }, position: 0 },
  ];
  h.flows = [];
  h.nodes = [];
  h.writes = [];
  h.secrets = new Set();
  h.limited = false;
  h.roleCalls = 0;
  h.raceOnce = false;
});

it('answers 404 while AUTOMATION_RULES_INTO_FLOWS_ENABLED is off, before any role or database work', async () => {
  vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'false');
  const res = await call({ request_id: REQ });
  expect(res.status).toBe(404);
  expect(h.roleCalls).toBe(0);
  expect(h.writes).toEqual([]);
});

it('refuses a viewer with 403 and writes nothing', async () => {
  h.role = 'viewer';
  expect((await call({ request_id: REQ })).status).toBe(403);
  expect(h.writes).toEqual([]);
});

it('makes one draft flow in the caller\'s workspace from the rule and leaves the rule as it was', async () => {
  const before = JSON.stringify([h.automations, h.steps]);
  const res = await call({ request_id: REQ });
  expect(res.status).toBe(201);
  const body = await res.json();
  expect(body.replay).toBe(false);
  expect(body.flow).toMatchObject({ status: 'draft', channel_scope: 'whatsapp' });
  expect(body.mapped.map((m: { to: string }) => m.to)).toEqual(['keyword', 'send_message', 'set_tag']);
  expect(body.issues).toEqual([]);
  expect(body.publish_issues.filter((i: { severity: string }) => i.severity === 'error')).toEqual([]);
  expect(h.flows).toHaveLength(1);
  expect(h.flows[0]).toMatchObject({ account_id: ACCOUNT_A, status: 'draft', trigger_type: 'keyword', entry_node_id: 'start', test_numbers: [] });
  expect(h.nodes.every((n) => n.account_id === ACCOUNT_A && n.flow_id === h.flows[0].id)).toBe(true);
  expect(h.nodes.map((n) => n.node_type)).toEqual(['start', 'send_message', 'set_tag', 'end']);
  // The rule and its steps are untouched: still active, same config.
  expect(JSON.stringify([h.automations, h.steps])).toBe(before);
});

it('is idempotent per request id: a retry answers the same draft and writes nothing more', async () => {
  const first = await (await call({ request_id: REQ })).json();
  const retry = await call({ request_id: REQ.toUpperCase() });
  expect(retry.status).toBe(200);
  const again = await retry.json();
  expect(again.replay).toBe(true);
  expect(again.flow.id).toBe(first.flow.id);
  expect(h.flows).toHaveLength(1);
  expect(h.writes).toEqual(['flows:create', 'flow_nodes:createMany']);
  // A new click (new request id) makes a second draft.
  expect((await call({ request_id: '0e0e0e0e-0000-4000-8000-000000000002' })).status).toBe(201);
  expect(h.flows).toHaveLength(2);
});

it('answers the winner\'s draft when two requests with the same id race', async () => {
  h.raceOnce = true;
  const res = await call({ request_id: REQ });
  expect(res.status).toBe(200);
  expect((await res.json()).replay).toBe(true);
  expect(h.flows).toHaveLength(1);
});

it("answers 404 for another workspace's rule and copies nothing", async () => {
  expect((await call({ request_id: REQ }, RULE_B)).status).toBe(404);
  expect((await call({ request_id: REQ }, 'not-a-uuid')).status).toBe(404);
  expect(h.writes).toEqual([]);
  expect(h.flows).toEqual([]);
});

it('needs a request id', async () => {
  expect((await call({})).status).toBe(400);
  expect((await call({ request_id: 'abc' })).status).toBe(400);
  expect((await call('not json')).status).toBe(400);
  expect(h.writes).toEqual([]);
});

it('is rate limited', async () => {
  h.limited = true;
  expect((await call({ request_id: REQ })).status).toBe(429);
  expect(h.writes).toEqual([]);
});

it('needs an admin to copy a webhook that names a secret workspace value, and never copies a typed secret', async () => {
  h.steps.push({ id: 's3', automation_id: RULE, account_id: ACCOUNT_A, parent_step_id: null, branch: null, step_type: 'send_webhook',
    step_config: { url: 'https://hooks.example.com', headers: { Authorization: '{{workspace.crm_key}}', 'X-Token': 'typed-secret-value' }, body_template: '{}' }, position: 2 });
  h.secrets = new Set(['crm_key']);
  expect((await call({ request_id: REQ })).status).toBe(403);
  expect(h.writes).toEqual([]);
  h.role = 'admin';
  const res = await call({ request_id: REQ });
  expect(res.status).toBe(201);
  const body = await res.json();
  expect(body.issues).toContainEqual(expect.objectContaining({ code: 'webhookSecretHeader', detail: 'X-Token' }));
  expect(JSON.stringify(h.nodes)).not.toContain('typed-secret-value');
});

it('reports what does not map and the publish validator verdict', async () => {
  h.steps = [{ id: 'c1', automation_id: RULE, account_id: ACCOUNT_A, parent_step_id: null, branch: null, step_type: 'condition',
    step_config: { subject: 'message_content', value: 'refund' }, position: 0 }];
  const body = await (await call({ request_id: REQ })).json();
  expect(body.issues).toEqual([expect.objectContaining({ code: 'conditionMessageContent' })]);
  expect(body.publish_issues.some((i: { severity: string }) => i.severity === 'error')).toBe(true);
  expect(h.flows[0].status).toBe('draft');
});
