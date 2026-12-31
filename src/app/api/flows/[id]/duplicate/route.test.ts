import { beforeEach, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const FLOW = '0f0f0f0f-0000-4000-8000-000000000001';
const ACCOUNT_A = '0a0a0a0a-0000-4000-8000-00000000000a';
const ACCOUNT_B = '0b0b0b0b-0000-4000-8000-00000000000b';

const h = vi.hoisted(() => ({
  accountId: '',
  role: 'agent',
  flows: [] as Row[],
  nodes: [] as Row[],
  writes: [] as string[],
  secrets: new Set<string>(),
  failNodeInsert: false,
  messengerPlan: true,
}));
vi.mock('@/lib/channels/workspace', () => ({ getWorkspaceChannels: async () => ({ enabled: ['whatsapp'], messenger: { available: h.messengerPlan, automation: true } }) }));
vi.mock('@/lib/workspace/attributes', () => ({ secretAttributeKeys: async () => h.secrets }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (minimum: string) => {
    const rank: Record<string, number> = { viewer: 0, agent: 1, admin: 2, owner: 3 };
    if (rank[h.role] < rank[minimum]) throw Object.assign(new Error('Insufficient workspace role'), { status: 403 });
    return { db: {}, accountId: h.accountId, userId: '0c0c0c0c-0000-4000-8000-00000000000c', role: h.role, account: { id: h.accountId, name: 'A' } };
  },
  toErrorResponse: (err: { status?: number }) => Response.json({ error: 'Forbidden' }, { status: err.status ?? 500 }),
}));

let nextId = 0;
// withTenant: one transaction over the in-memory tables; a throw rolls every write back.
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: { accountId: string }, op: (tx: unknown) => Promise<unknown>) => {
    const saved = { flows: [...h.flows], nodes: [...h.nodes] };
    const own = (row: Row) => row.account_id === ctx.accountId;
    const tx = {
      flows: {
        findFirst: async ({ where }: { where: Row }) =>
          h.flows.find((f) => own(f) && f.id === where.id && f.account_id === where.account_id) ?? null,
        create: async ({ data }: { data: Row }) => {
          h.writes.push('flows:create');
          const row = { id: `0d0d0d0d-0000-4000-8000-${String(++nextId).padStart(12, '0')}`, ...data };
          h.flows.push(row);
          return row;
        },
      },
      flow_nodes: {
        findMany: async ({ where }: { where: Row }) =>
          h.nodes.filter((n) => own(n) && n.flow_id === where.flow_id && n.account_id === where.account_id),
        createMany: async ({ data }: { data: Row[] }) => {
          h.writes.push('flow_nodes:createMany');
          // Half the rows land before the failure, as a real mid-insert error would leave them.
          h.nodes.push(...data.slice(0, h.failNodeInsert ? 1 : data.length));
          if (h.failNodeInsert) throw new Error('node insert failed');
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
import { getT } from '@/lib/i18n/translate';

// Translated, so read it the same way the route does ("Copy of Welcome" in English).
const copyName = getT('Api')('flows.copyName', { name: 'Welcome' });

const call = (init: RequestInit = {}) => POST(new Request('http://localhost/', { method: 'POST', ...init }), { params: Promise.resolve({ id: FLOW }) });
const duplicate = () => call();
const duplicateTo = (body: unknown) => call({ body: JSON.stringify(body) });
const apiNode = { flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'call', node_type: 'api_request', position_x: 5, position_y: 6,
  config: { method: 'GET', url: 'https://api.example.com/', headers: [{ key: 'Authorization', value: 'Bearer {{workspace.api_key}}' }] } };
const copies = () => h.flows.filter((f) => f.id !== FLOW);

beforeEach(() => {
  h.accountId = ACCOUNT_A;
  h.role = 'agent';
  h.writes = [];
  h.secrets = new Set();
  h.failNodeInsert = false;
  h.flows = [{
    id: FLOW, account_id: ACCOUNT_A, user_id: 'author', name: 'Welcome', description: 'Greets people', status: 'active',
    trigger_type: 'keyword', trigger_config: { keywords: ['hi'] }, extra_triggers: [], entry_node_id: 'start', fallback_policy: { mode: 'end' },
    channel_scope: 'whatsapp', test_numbers: ['919876543210'], execution_count: 42,
  }];
  h.nodes = [
    { flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'start', node_type: 'start', config: { next_node_key: 'done' }, position_x: 1, position_y: 2 },
    { flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'done', node_type: 'end', config: {}, position_x: 3, position_y: 4 },
  ];
});

it('does not copy a flow with a map pin step while its switch is off, and does while it is on (A05)', async () => {
  h.nodes.push({ flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'pin', node_type: 'send_location', position_x: 5, position_y: 6,
    config: { latitude: 1, longitude: 2, name: 'Shop', next_node_key: 'done' } });
  try {
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', '');
    const refused = await duplicate();
    expect([refused.status, (await refused.json()).code]).toEqual([400, 'step_not_enabled']);
    expect(h.writes).toEqual([]);
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', 'true');
    const { flow } = await (await duplicate()).json();
    expect(h.nodes.find((n) => n.flow_id === flow.id && n.node_key === 'pin')?.config).toEqual({ latitude: 1, longitude: 2, name: 'Shop', next_node_key: 'done' });
    // To Instagram: copied as it is, and shown as a problem to solve.
    const { issues } = await (await duplicateTo({ channel_scope: 'instagram' })).json();
    expect(issues).toEqual([expect.objectContaining({ severity: 'error', node_key: 'pin', field: 'node_type' })]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps the backup SMS of a template step in a copy, also while its switch is off (v2.3-d)', async () => {
  const config = { template_name: 'promo', next_node_key: 'done', fallback_rule: { steps: [{ channel: 'sms', template_id: 't1', values: { Name: { type: 'static', value: '{{vars.x}}' } } }], on_marketing_limit: false } };
  h.nodes.push({ flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'offer', node_type: 'send_template', position_x: 5, position_y: 6, config });
  const { flow } = await (await duplicate()).json();
  expect(h.nodes.find((n) => n.flow_id === flow.id && n.node_key === 'offer')?.config).toEqual(config);
});

it('keeps "skip if known" and "returning customer" in a copy, also on the other channel (A05)', async () => {
  const ask = { prompt_text: 'City?', var_key: 'city', save_to: { target: 'contact_field', key: 'company' }, skip_if_known: true, next_node_key: 'done' };
  const who = { rules: [{ subject: 'system', subject_key: 'returning', operator: 'equals', value: 'true' }], true_next: 'ask', false_next: 'done' };
  h.nodes.push({ flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'ask', node_type: 'collect_input', position_x: 5, position_y: 6, config: ask },
    { flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'who', node_type: 'condition', position_x: 7, position_y: 8, config: who });
  for (const copy of [await duplicate(), await duplicateTo({ channel_scope: 'instagram' })]) {
    expect(copy.status).toBe(201);
    const { flow, issues } = await copy.json();
    expect(issues).toEqual([]);
    expect(h.nodes.filter((n) => n.flow_id === flow.id && ['ask', 'who'].includes(n.node_key as string)).map((n) => n.config)).toEqual([ask, who]);
  }
});

it('keeps the entry limit in a copy, also on the other channel (A05)', async () => {
  h.flows[0].fallback_policy = { mode: 'end', entry_limit: 24 };
  for (const copy of [await duplicate(), await duplicateTo({ channel_scope: 'instagram' })])
    expect((await copy.json()).flow.fallback_policy).toEqual({ mode: 'end', entry_limit: 24 });
});

it('copies the flow and every node into a new draft owned by the caller', async () => {
  const response = await duplicate();
  expect(response.status).toBe(201);
  const { flow, issues, dropped_triggers } = await response.json();
  expect(copyName).not.toBe('Welcome');
  expect(flow).toMatchObject({
    user_id: '0c0c0c0c-0000-4000-8000-00000000000c', account_id: ACCOUNT_A, name: copyName, description: 'Greets people', status: 'draft',
    trigger_type: 'keyword', trigger_config: { keywords: ['hi'] }, entry_node_id: 'start', fallback_policy: { mode: 'end' }, test_numbers: [],
    channel_scope: 'whatsapp',
  });
  expect([issues, dropped_triggers]).toEqual([[], []]);
  expect(flow.execution_count).toBeUndefined();
  expect(h.nodes.filter((n) => n.flow_id === flow.id).map(({ node_key, node_type, config, position_x, position_y, account_id }) =>
    ({ node_key, node_type, config, position_x, position_y, account_id }))).toEqual([
    { node_key: 'start', node_type: 'start', config: { next_node_key: 'done' }, position_x: 1, position_y: 2, account_id: ACCOUNT_A },
    { node_key: 'done', node_type: 'end', config: {}, position_x: 3, position_y: 4, account_id: ACCOUNT_A },
  ]);
  // The source is untouched.
  expect(h.flows[0]).toMatchObject({ id: FLOW, status: 'active', test_numbers: ['919876543210'] });
});

it('keeps the source flow channel scope and its extra triggers, as stored, on a same-channel copy', async () => {
  const extras = [{ trigger_type: 'ig_story_reply', config: { keywords: ['x'] } }];
  Object.assign(h.flows[0], { channel_scope: 'instagram', trigger_type: 'ig_comment', trigger_config: { post_scope: 'any', instagram_account_id: 'ig-1' }, extra_triggers: extras });
  const response = await duplicate();
  expect(response.status).toBe(201);
  const { flow, dropped_triggers } = await response.json();
  expect(flow).toMatchObject({ channel_scope: 'instagram', trigger_type: 'ig_comment',
    trigger_config: { post_scope: 'any', instagram_account_id: 'ig-1' }, extra_triggers: extras });
  expect(dropped_triggers).toEqual([]);
});

it('copies into the asked-for channel, which is how a legacy flow on both channels is split', async () => {
  h.flows[0].channel_scope = 'any';
  const whatsapp = await duplicateTo({ channel_scope: 'whatsapp' });
  const instagram = await duplicateTo({ channel_scope: 'instagram' });
  expect([whatsapp.status, instagram.status]).toEqual([201, 201]);
  expect((await whatsapp.json()).flow.channel_scope).toBe('whatsapp');
  expect((await instagram.json()).flow.channel_scope).toBe('instagram');
  // The original stays, so runs pinned to its published version finish.
  expect(h.flows[0]).toMatchObject({ id: FLOW, channel_scope: 'any', status: 'active' });
});

it("never makes a new 'any' flow: a legacy source copied without a channel becomes WhatsApp", async () => {
  h.flows[0].channel_scope = 'any';
  const response = await duplicate();
  expect((await response.json()).flow.channel_scope).toBe('whatsapp');
});

it('[left-e] copies a website chat flow only to a website chat flow, and only while the switch is on', async () => {
  h.flows[0].channel_scope = 'webchat';
  expect((await duplicate()).status).toBe(400);
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('WEBCHAT_FLOWS_ENABLED', 'true');
  try {
    expect((await duplicateTo({ channel_scope: 'whatsapp' })).status).toBe(400);
    h.flows[0].channel_scope = 'whatsapp';
    expect((await duplicateTo({ channel_scope: 'webchat' })).status).toBe(400);
    expect(h.writes).toEqual([]);
    h.flows[0].channel_scope = 'webchat';
    const copy = await duplicate();
    expect(copy.status).toBe(201);
    expect((await copy.json()).flow).toMatchObject({ channel_scope: 'webchat', status: 'draft' });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('[v2.3-g] copies a Messenger flow only to a Messenger flow, while the switch is on and the plan has Messenger', async () => {
  h.flows[0].channel_scope = 'messenger';
  expect((await duplicate()).status).toBe(400);
  vi.stubEnv('MESSENGER_ENABLED', 'true');
  vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', 'true');
  try {
    for (const channel_scope of ['whatsapp', 'instagram', 'webchat']) expect((await duplicateTo({ channel_scope })).status).toBe(400);
    for (const source of ['whatsapp', 'any']) {
      h.flows[0].channel_scope = source;
      expect((await duplicateTo({ channel_scope: 'messenger' })).status).toBe(400);
    }
    h.flows[0].channel_scope = 'messenger';
    h.messengerPlan = false;
    const refused = await duplicate();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'channel_disabled', channel: 'messenger' });
    expect(h.writes).toEqual([]);
    h.messengerPlan = true;
    const copy = await duplicate();
    expect(copy.status).toBe(201);
    expect((await copy.json()).flow).toMatchObject({ channel_scope: 'messenger', status: 'draft' });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("refuses an 'any', unknown or malformed channel before writing anything", async () => {
  for (const body of [{ channel_scope: 'any' }, { channel_scope: 'sms' }, { channel_scope: 1 }, [1]]) {
    expect((await duplicateTo(body)).status).toBe(400);
  }
  expect((await call({ body: '{nope' })).status).toBe(400);
  expect(h.writes).toEqual([]);
});

// ------------------------------------------------------------ copy to the other channel (P3 row 3)

it('copies an Instagram flow to WhatsApp keeping every trigger WhatsApp has, and reports the dropped ones', async () => {
  Object.assign(h.flows[0], {
    channel_scope: 'instagram', trigger_type: 'ig_comment', trigger_config: { post_scope: 'any' },
    extra_triggers: [
      { trigger_type: 'keyword', config: { keywords: ['price'], instagram_account_id: '0e0e0e0e-0000-4000-8000-00000000000e' } },
      { trigger_type: 'ig_story_reply', config: {} },
      { trigger_type: 'default_reply', config: { frequency: 'every_time' } },
    ],
  });
  const response = await duplicateTo({ channel_scope: 'whatsapp' });
  expect(response.status).toBe(201);
  const { flow, issues, dropped_triggers } = await response.json();
  // The first trigger WhatsApp offers becomes the primary; the Instagram account binding is left behind.
  expect(flow).toMatchObject({ channel_scope: 'whatsapp', status: 'draft', trigger_type: 'keyword', trigger_config: { keywords: ['price'] },
    extra_triggers: [{ trigger_type: 'default_reply', config: { frequency: 'every_time' } }] });
  expect(dropped_triggers).toEqual(['ig_comment', 'ig_story_reply']);
  // Each dropped trigger is a warning; WhatsApp keeping an extra trigger is a publish error the user resolves.
  expect(issues.filter((i: { severity: string; field?: string }) => i.severity === 'warning' && i.field === 'trigger_type')).toHaveLength(2);
  expect(issues.some((i: { severity: string; field?: string }) => i.severity === 'error' && i.field === 'extra_triggers')).toBe(true);
});

it('copies a WhatsApp flow to Instagram, dropping a WhatsApp-only trigger and starting by hand when none is left', async () => {
  Object.assign(h.flows[0], { trigger_type: 'template_reply', trigger_config: { template_name: 'promo' } });
  const response = await duplicateTo({ channel_scope: 'instagram' });
  expect(response.status).toBe(201);
  const { flow, dropped_triggers, issues } = await response.json();
  expect(flow).toMatchObject({ channel_scope: 'instagram', trigger_type: 'manual', trigger_config: {}, extra_triggers: [] });
  expect(dropped_triggers).toEqual(['template_reply']);
  expect(issues[0]).toMatchObject({ severity: 'warning', scope: 'trigger' });
  expect(issues[0].message).toContain('template_reply');
});

it('keeps a step the target channel lacks but leaves the copy a draft with an error on that step', async () => {
  h.nodes[0].config = { next_node_key: 'tpl' };
  h.nodes.push({ flow_id: FLOW, account_id: ACCOUNT_A, node_key: 'tpl', node_type: 'send_template',
    config: { template_name: 'welcome', language: 'en', next_node_key: 'done' }, position_x: 0, position_y: 0 });
  const response = await duplicateTo({ channel_scope: 'instagram' });
  expect(response.status).toBe(201);
  const { flow, issues } = await response.json();
  expect(flow.status).toBe('draft');
  expect(h.nodes.filter((n) => n.flow_id === flow.id).map((n) => n.node_key)).toEqual(['start', 'done', 'tpl']);
  expect(issues).toContainEqual(expect.objectContaining({ severity: 'error', scope: 'node', node_key: 'tpl', field: 'node_type' }));
});

it('writes nothing when a step insert fails mid-way: no flow and no orphan steps', async () => {
  h.failNodeInsert = true;
  const response = await duplicateTo({ channel_scope: 'instagram' });
  expect(response.status).toBe(500);
  // No database text reaches the browser.
  expect((await response.json()).error).not.toContain('node insert failed');
  expect(h.flows.map((f) => f.id)).toEqual([FLOW]);
  expect(h.nodes.every((n) => n.flow_id === FLOW)).toBe(true);
  expect(h.writes).toEqual(['flows:create', 'flow_nodes:createMany']);
});

// ------------------------------------------------------------ tenancy and roles

it("returns 404 for another account's flow, on either channel, without writing anything", async () => {
  h.flows[0].account_id = ACCOUNT_B;
  h.nodes.forEach((n) => { n.account_id = ACCOUNT_B; });
  expect((await duplicate()).status).toBe(404);
  expect((await duplicateTo({ channel_scope: 'instagram' })).status).toBe(404);
  expect(h.writes).toEqual([]);
  expect(copies()).toEqual([]);
});

it('returns 404 for a malformed id without reading anything', async () => {
  const response = await POST(new Request('http://localhost/', { method: 'POST' }), { params: Promise.resolve({ id: 'flow-a' }) });
  expect(response.status).toBe(404);
  expect(h.writes).toEqual([]);
});

it('refuses a viewer, on either channel, before writing anything', async () => {
  h.role = 'viewer';
  expect((await duplicate()).status).toBe(403);
  expect((await duplicateTo({ channel_scope: 'instagram' })).status).toBe(403);
  expect(h.writes).toEqual([]);
});

it("refuses an agent copying an API step that uses a secret, to either channel, but lets an admin", async () => {
  h.secrets = new Set(['api_key']);
  h.nodes.push(apiNode);
  for (const refused of [await duplicate(), await duplicateTo({ channel_scope: 'instagram' })]) {
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toMatch(/admin/i);
  }
  expect(h.writes).toEqual([]);

  h.role = 'admin';
  expect((await duplicate()).status).toBe(201);
});

it('lets an agent copy an API step that uses no secret value', async () => {
  h.secrets = new Set(['other_key']);
  h.nodes.push(apiNode);
  expect((await duplicate()).status).toBe(201);
});
