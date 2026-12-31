import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildQuery } from '@/lib/data/builder';
import type { QuerySpec, Row } from '@/lib/data/types';

// GET/POST /api/flows per channel (Stage 1): a section lists its own flows plus
// legacy 'any' ones, a create belongs to one channel, and API clients that
// name no channel keep today's behaviour (every flow; new flows on WhatsApp).
const h = vi.hoisted(() => ({
  accountId: 'account-a',
  role: 'agent',
  flows: [] as Row[],
  nodes: [] as Row[],
  writes: [] as QuerySpec[],
  signedIn: true,
  // Stage 5 CTR: a browser session (null for an API-key caller) and the tenant each stats read ran as.
  session: true,
  tenants: [] as unknown[],
  statsIds: [] as string[][],
  /** left-e: the workspace's website chat, as getWorkspaceChannels reports it. */
  webchat: undefined as { available: boolean; flows?: true } | undefined,
  /** v2.3-g: the same for Messenger. */
  messenger: undefined as { available: boolean; automation?: true } | undefined,
}));
vi.mock('@/lib/channels/workspace', () => ({ getWorkspaceChannels: async () => ({ enabled: ['whatsapp', 'instagram'], webchat: h.webchat, messenger: h.messenger }) }));

vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/session')>()),
  requireSession: async () => {
    if (!h.session) throw new Error('no session');
    return { accountId: h.accountId, userId: 'author', role: h.role, sessionId: 's' };
  },
}));
vi.mock('@/lib/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/tenant')>()),
  withTenant: async (context: unknown, operation: (tx: unknown) => Promise<unknown>) => {
    h.tenants.push(context);
    return operation({});
  },
}));
vi.mock('@/lib/flows/link-tracking', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flows/link-tracking')>()),
  flowLinkStats: async (_tx: unknown, _accountId: string, ids: string[]) => {
    h.statsIds.push(ids);
    return new Map([['wa', { sent: 4, clicked: 1 }]]);
  },
}));

class Forbidden extends Error {
  status = 403;
}
vi.mock('@/lib/data/server', () => ({ createClient: async () => db() }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async (minimum: string) => {
    if (minimum === 'agent' && h.role === 'viewer') throw new Forbidden();
    return { db: db(), accountId: h.accountId, userId: 'author', role: h.role };
  },
  toErrorResponse: (err: unknown) => Response.json({ error: 'Forbidden' }, { status: err instanceof Forbidden ? 403 : 500 }),
}));

let nextId = 0;
function db() {
  return {
    auth: { getUser: async () => ({ data: { user: h.signedIn ? { id: 'author' } : null }, error: null }) },
    from: (table: string) =>
      buildQuery(table, async (spec) => {
        const source = table === 'flows' ? h.flows : table === 'flow_nodes' ? h.nodes : [{ account_id: h.accountId, user_id: 'author' }];
        // RLS: the caller sees only its own account's rows.
        const matches = (row: Row) => row.account_id === h.accountId && spec.filters.every((f) =>
          f.op === 'in' ? (f.value as unknown[]).includes(row[f.field]) : f.op === 'neq' ? row[f.field] !== f.value : row[f.field] === f.value);
        if (spec.operation === 'insert') {
          h.writes.push(spec);
          const values = (Array.isArray(spec.values) ? spec.values : [spec.values!]).map((row) => ({
            id: table === 'flows' ? `flow-${++nextId}` : undefined, ...row,
          }));
          source.push(...values);
          return { data: spec.cardinality ? values[0] : values, error: null };
        }
        const found = source.filter(matches);
        return { data: spec.cardinality ? (found[0] ?? null) : found, error: null };
      }),
  };
}

import { GET, POST } from './route';
import { getFlowTemplate } from '@/lib/flows/templates';

const list = (query = '') => GET(new Request(`http://localhost/api/flows${query}`));
const create = (body: unknown) => POST(new Request('http://localhost/api/flows', { method: 'POST', body: JSON.stringify(body) }));
const flow = (id: string, channel_scope: string, account_id = 'account-a') => ({ id, account_id, name: id, channel_scope });

beforeEach(() => {
  h.accountId = 'account-a';
  h.role = 'agent';
  h.signedIn = true;
  h.session = true;
  h.tenants = [];
  h.statsIds = [];
  h.writes = [];
  h.nodes = [];
  h.flows = [flow('wa', 'whatsapp'), flow('ig', 'instagram'), flow('both', 'any'), flow('other', 'whatsapp', 'account-b')];
});

describe('[left-e] website chat flows', () => {
  const webchatFlow = { name: 'Greeting', channel_scope: 'webchat', trigger_type: 'first_inbound_message', trigger_config: {} };
  const on = () => { vi.stubEnv('WEBCHAT_ENABLED', 'true'); vi.stubEnv('WEBCHAT_FLOWS_ENABLED', 'true'); h.webchat = { available: true, flows: true }; };
  beforeEach(() => { h.webchat = undefined; h.flows.push(flow('web', 'webchat'), flow('web-b', 'webchat', 'account-b')); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('off: neither listed by name nor created, and never in the default list', async () => {
    expect((await list('?channel=webchat')).status).toBe(400);
    expect((await create(webchatFlow)).status).toBe(400);
    expect(h.writes).toEqual([]);
    expect((await (await list()).json()).flows.map((f: Row) => f.id).sort()).toEqual(['both', 'ig', 'wa']);
  });

  it("on: ?channel=webchat lists only this workspace's website chat flows; the other lists stay without them", async () => {
    on();
    expect((await (await list('?channel=webchat')).json()).flows.map((f: Row) => f.id)).toEqual(['web']);
    expect((await (await list()).json()).flows.map((f: Row) => f.id).sort()).toEqual(['both', 'ig', 'wa']);
  });

  it('on: creates a draft; refuses a trigger the website chat does not have, and a plan without web chat', async () => {
    on();
    const response = await create(webchatFlow);
    expect(response.status).toBe(201);
    expect((await response.json()).flow).toMatchObject({ channel_scope: 'webchat', trigger_type: 'first_inbound_message' });
    h.writes = [];
    expect((await create({ ...webchatFlow, trigger_type: 'manual' })).status).toBe(400);
    h.webchat = { available: false, flows: true };
    const refused = await create(webchatFlow);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'channel_disabled' });
    expect(h.writes).toEqual([]);
  });
});

describe('[v2.3-g] Messenger flows', () => {
  const messengerFlow = { name: 'Greeting', channel_scope: 'messenger', trigger_type: 'default_reply', trigger_config: {} };
  const on = () => { vi.stubEnv('MESSENGER_ENABLED', 'true'); vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', 'true'); h.messenger = { available: true, automation: true }; };
  beforeEach(() => { h.messenger = undefined; h.flows.push(flow('ms', 'messenger'), flow('ms-b', 'messenger', 'account-b')); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const ids = async (query = '') => (await (await list(query)).json()).flows.map((f: Row) => f.id).sort();

  it('off (also with one switch only): neither listed by name nor created, and never in the other lists', async () => {
    h.messenger = { available: true };
    for (const env of [{}, { MESSENGER_ENABLED: 'true' }, { MESSENGER_AUTOMATION_ENABLED: 'true' }, { MESSENGER_ENABLED: 'true', MESSENGER_AUTOMATION_ENABLED: '1' }]) {
      vi.unstubAllEnvs();
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      expect((await list('?channel=messenger')).status).toBe(400);
      expect((await create(messengerFlow)).status).toBe(400);
    }
    expect(h.writes).toEqual([]);
    expect(await ids()).toEqual(['both', 'ig', 'wa']);
  });

  it("on: ?channel=messenger lists only this workspace's Messenger flows, without the old flows on both channels; the other lists stay without them", async () => {
    on();
    expect(await ids('?channel=messenger')).toEqual(['ms']);
    expect(await ids()).toEqual(['both', 'ig', 'wa']);
    expect(await ids('?channel=instagram')).toEqual(['both', 'ig']);
  });

  it('on: creates a draft; refuses a trigger Messenger does not have, a template, a viewer and a plan without Messenger', async () => {
    on();
    const response = await create(messengerFlow);
    expect(response.status).toBe(201);
    expect((await response.json()).flow).toMatchObject({ channel_scope: 'messenger', trigger_type: 'default_reply', status: 'draft', account_id: 'account-a' });
    expect((await (await create({ name: 'Plain', channel_scope: 'messenger' })).json()).flow.trigger_type).toBe('keyword');
    h.writes = [];
    const trigger = await create({ ...messengerFlow, trigger_type: 'ig_comment' });
    expect(trigger.status).toBe(400);
    expect((await trigger.json()).error).toContain('Messenger');
    expect((await create({ template_slug: 'welcome_menu', channel_scope: 'messenger' })).status).toBe(400);
    h.role = 'viewer';
    expect((await create(messengerFlow)).status).toBe(403);
    h.role = 'agent';
    for (const state of [{ available: false, automation: true as const }, undefined]) {
      h.messenger = state;
      const refused = await create(messengerFlow);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'channel_disabled', channel: 'messenger', error: expect.stringContaining('Messenger') });
    }
    expect(h.writes).toEqual([]);
  });
});

describe('GET /api/flows', () => {
  it("lists one section: the channel's own flows plus legacy flows on both channels", async () => {
    const whatsapp = await (await list('?channel=whatsapp')).json();
    expect(whatsapp.flows.map((f: Row) => f.id).sort()).toEqual(['both', 'wa']);
    const instagram = await (await list('?channel=instagram')).json();
    expect(instagram.flows.map((f: Row) => f.id).sort()).toEqual(['both', 'ig']);
  });

  it("lists every flow of the caller's workspace without a channel (API clients), never another workspace's", async () => {
    const all = await (await list()).json();
    expect(all.flows.map((f: Row) => f.id).sort()).toEqual(['both', 'ig', 'wa']);
  });

  it('refuses an unknown channel and a signed-out caller', async () => {
    expect((await list('?channel=sms')).status).toBe(400);
    expect((await list('?channel=any')).status).toBe(400);
    h.signedIn = false;
    expect((await list('?channel=whatsapp')).status).toBe(401);
  });

  it("adds each listed flow's CTR, read as the caller's own workspace (a dash without a tracked link)", async () => {
    const body = await (await list('?channel=whatsapp')).json();
    expect(h.tenants).toEqual([expect.objectContaining({ accountId: 'account-a', role: 'agent' })]);
    expect(h.statsIds[0].sort()).toEqual(['both', 'wa']);
    const byId = new Map(body.flows.map((f: Row) => [f.id, f]));
    expect(byId.get('wa')).toMatchObject({ ctr: 25, link_stats: { sent: 4, clicked: 1 } });
    expect(byId.get('both')).toMatchObject({ ctr: null, link_stats: { sent: 0, clicked: 0 } });
  });

  it('still lists flows, without stats or a log line, for a caller with no browser session (API key)', async () => {
    h.session = false;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await (await list()).json();
    expect(body.flows.map((f: Row) => f.ctr)).toEqual([null, null, null]);
    expect(h.tenants).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('POST /api/flows', () => {
  const inserted = () => h.writes.filter((w) => w.resource === 'flows').map((w) => w.values as Row);

  it('creates a blank flow in the asked-for channel, and on WhatsApp when none is named', async () => {
    expect((await create({ name: 'IG', channel_scope: 'instagram' })).status).toBe(201);
    expect((await create({ name: 'Legacy client' })).status).toBe(201);
    expect(inserted().map((row) => row.channel_scope)).toEqual(['instagram', 'whatsapp']);
    expect(inserted()[0]).toMatchObject({ account_id: 'account-a', user_id: 'author', status: 'draft' });
  });

  it("refuses a new 'any' flow or an unknown channel without writing", async () => {
    for (const channel_scope of ['any', 'sms', 1, null]) {
      expect((await create({ name: 'x', channel_scope })).status).toBe(400);
    }
    expect(h.writes).toEqual([]);
  });

  it("creates a template in the asked-for channel only when the template fits it", async () => {
    // store_locator asks for a location: a WhatsApp-only step. welcome_menu fits both channels.
    expect((await create({ template_slug: 'store_locator' })).status).toBe(201);
    expect((await create({ template_slug: 'welcome_menu', channel_scope: 'instagram' })).status).toBe(201);
    expect(inserted().map((row) => row.channel_scope)).toEqual(['whatsapp', 'instagram']);
    h.writes = [];
    const refused = await create({ template_slug: 'store_locator', channel_scope: 'instagram' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain('Instagram');
    expect(h.writes).toEqual([]);
  });

  // P3 row 4: a template's trigger can be replaced at create time.
  it("replaces a template's trigger with one its channel offers", async () => {
    const res = await create({ template_slug: 'welcome_menu', channel_scope: 'whatsapp', trigger_type: 'default_reply',
      trigger_config: { frequency: 'every_time' } });
    expect(res.status).toBe(201);
    expect(inserted()[0]).toMatchObject({ account_id: 'account-a', user_id: 'author', status: 'draft', channel_scope: 'whatsapp',
      trigger_type: 'default_reply', trigger_config: { frequency: 'every_time' } });
    // The template's steps are still copied.
    expect(h.nodes.length).toBe(getFlowTemplate('welcome_menu')!.nodes.length);
  });

  it("starts a new trigger type from an empty config, and keeps the template's trigger when only its config changes", async () => {
    await create({ template_slug: 'welcome_menu', trigger_type: 'manual' });
    await create({ template_slug: 'welcome_menu', trigger_config: { keywords: ['opening hours'], match_type: 'exact' } });
    await create({ template_slug: 'welcome_menu', trigger_type: 'keyword' });
    const [manual, config, same] = inserted();
    expect(manual).toMatchObject({ trigger_type: 'manual', trigger_config: {} });
    expect(config).toMatchObject({ trigger_type: 'keyword', trigger_config: { keywords: ['opening hours'], match_type: 'exact' } });
    expect(same).toMatchObject({ trigger_type: 'keyword', trigger_config: getFlowTemplate('welcome_menu')!.trigger_config });
  });

  it('refuses a trigger the channel lacks, an unknown trigger, or a malformed config, without writing', async () => {
    const lacking = await create({ template_slug: 'welcome_menu', channel_scope: 'whatsapp', trigger_type: 'ig_comment' });
    expect(lacking.status).toBe(400);
    expect((await lacking.json()).error).toContain('WhatsApp');
    expect((await create({ template_slug: 'welcome_menu', channel_scope: 'instagram', trigger_type: 'order_received' })).status).toBe(400);
    expect((await create({ template_slug: 'welcome_menu', trigger_type: 'drop_table' })).status).toBe(400);
    expect((await create({ template_slug: 'welcome_menu', trigger_type: 7 })).status).toBe(400);
    for (const trigger_config of [null, [], 'x', { blob: 'x'.repeat(17 * 1024) }]) {
      expect((await create({ template_slug: 'welcome_menu', trigger_type: 'default_reply', trigger_config })).status).toBe(400);
    }
    expect(h.writes).toEqual([]);
  });

  it('takes an order trigger for an Instagram ready-made only while INSTAGRAM_ORDER_FLOWS_ENABLED is on (backlog 339)', async () => {
    vi.stubEnv('INSTAGRAM_ENABLED', 'true');
    const make = () => create({ template_slug: 'welcome_menu', channel_scope: 'instagram', trigger_type: 'order_shipped' });
    try {
      expect((await make()).status).toBe(400);
      expect(h.writes).toEqual([]);
      vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', 'true');
      expect((await make()).status).toBe(201);
      expect(inserted()[0]).toMatchObject({ channel_scope: 'instagram', trigger_type: 'order_shipped' });
      // The two payment triggers keep their own switch as well.
      expect((await create({ template_slug: 'welcome_menu', channel_scope: 'instagram', trigger_type: 'payment_failed' })).status).toBe(400);
    } finally { vi.unstubAllEnvs(); }
  });

  it("copies a template's own answer to an unknown reply, and leaves the default to the others", async () => {
    for (const name of ['SHOPIFY_STARTER_FLOWS_ENABLED', 'EXTERNAL_ORDERS_ENABLED', 'NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED']) vi.stubEnv(name, 'true');
    try {
      expect((await create({ template_slug: 'shopify_order_paid' })).status).toBe(201);
      expect((await create({ template_slug: 'welcome_menu' })).status).toBe(201);
      expect(inserted()[0]).toMatchObject({ fallback_policy: { on_unknown_reply: 'ignore', on_timeout_hours: 24 } });
      expect(inserted()[1]).not.toHaveProperty('fallback_policy');
    } finally { vi.unstubAllEnvs(); }
  });

  it('creates the WhatsApp default reply ready-made on WhatsApp only', async () => {
    expect((await create({ template_slug: 'wa_default_reply' })).status).toBe(201);
    expect(inserted()[0]).toMatchObject({ channel_scope: 'whatsapp', trigger_type: 'default_reply', trigger_config: { frequency: 'once_per_24h' } });
    h.writes = [];
    expect((await create({ template_slug: 'wa_default_reply', channel_scope: 'instagram' })).status).toBe(400);
    expect(h.writes).toEqual([]);
  });

  it('refuses a viewer a template trigger override', async () => {
    h.role = 'viewer';
    expect((await create({ template_slug: 'welcome_menu', trigger_type: 'default_reply' })).status).toBe(403);
    expect(h.writes).toEqual([]);
  });

  // P3 row 10a: the Rules-into-Flows triggers exist only while AUTOMATION_RULES_INTO_FLOWS_ENABLED is on.
  it('refuses the Rules-into-Flows triggers with the flag off, on both create paths, without writing', async () => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', '');
    for (const trigger_type of ['tag_removed', 'field_changed', 'conversation_assigned', 'contact_date', 'message_received', 'button_reply', 'schedule']) {
      const plain = await create({ name: 'x', channel_scope: 'whatsapp', trigger_type });
      expect(plain.status).toBe(400);
      expect((await plain.json()).code).toBe('trigger_not_enabled');
      expect((await create({ template_slug: 'welcome_menu', channel_scope: 'whatsapp', trigger_type })).status).toBe(400);
    }
    expect(h.writes).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('creates a Rules-into-Flows trigger with the flag on, and still refuses a viewer', async () => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
    expect((await create({ name: 'Tag gone', channel_scope: 'whatsapp', trigger_type: 'tag_removed', trigger_config: {} })).status).toBe(201);
    expect(inserted()[0]).toMatchObject({ account_id: 'account-a', trigger_type: 'tag_removed', status: 'draft' });
    h.writes = [];
    h.role = 'viewer';
    expect((await create({ name: 'x', channel_scope: 'whatsapp', trigger_type: 'tag_removed' })).status).toBe(403);
    expect(h.writes).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('refuses a viewer before reading the body', async () => {
    h.role = 'viewer';
    expect((await create({ name: 'x', channel_scope: 'whatsapp' })).status).toBe(403);
    expect(h.writes).toEqual([]);
  });
});
