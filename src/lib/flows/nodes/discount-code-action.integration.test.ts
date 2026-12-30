// Backlog 341 on PostgreSQL: the flow action "Create discount code". A retry or a second worker finds the code already made,
// a WhatsApp or Instagram message later in the run carries it, and only admins may put the action into a flow.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
import { disconnectDatabases } from '@/lib/db/prisma';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { startFlowById } from '@/lib/flows/engine';
import type { FlowAction, FlowRunRow } from '@/lib/flows/types';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { setRouteHeader } from '@/lib/auth/route-header';
import { executeQuery } from '@/lib/repositories/crm';
import { validateQuery } from '@/lib/data/contracts';
import { endRun } from '@/lib/flows/engine/control';
import { runActions } from './actions';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const seed = String(Date.now()).slice(-9);
let a: TenantFixture, b: TenantFixture, n = 0;
const CODE = { type: 'create_discount_code', percent: 20, hours: 24, var_key: 'gift' } as const;

describe.skipIf(!fixtureDatabaseUrls())('"Create discount code" flow action (backlog 341)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'b341flow' }));
    await q(`INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',0,true)
      ON CONFLICT (account_id) DO UPDATE SET checkout_enabled=true`, [a.accountId]);
  }, 120_000);
  beforeEach(() => {
    for (const [k, v] of Object.entries({ ONE_TIME_CODES_ENABLED: 'true', INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
      INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test' })) vi.stubEnv(k, v);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  const person = async () => (await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
    [a.accountId, a.users.owner.userId, 'Lead', `+9182${seed.slice(-5)}${String(++n).padStart(3, '0')}`]))[0].id;
  const newRun = async () => {
    const contactId = await person();
    const [{ id: conversationId }] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,channel) VALUES($1,$2,$3,'whatsapp') RETURNING id",
      [a.accountId, a.users.owner.userId, contactId]);
    const [{ id: flow }] = await q<{ id: string }>("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Gift','manual') RETURNING id", [a.accountId, a.users.owner.userId]);
    return (await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars)
      VALUES($1,$2,$3,$4,$5,'active','act','{"kept":"yes"}') RETURNING *`, [a.accountId, flow, a.users.owner.userId, contactId, conversationId]))[0];
  };
  /** The same contact starts the same flow again (an event run, so that both can be active). */
  const again = async (run: Record<string, unknown>, over: { flow?: unknown; contact?: unknown } = {}) => (await q(
    `INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars,run_kind)
      VALUES($1,$2,$3,$4,$5,'active','act','{}','event') RETURNING *`,
    [a.accountId, over.flow ?? run.flow_id, a.users.owner.userId, over.contact ?? run.contact_id, over.contact ? null : run.conversation_id]))[0];
  const redeem = async (run: Record<string, unknown>, code: string, status: string) => {
    const [{ id: order }] = await q<{ id: string }>(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,status,payment_method)
      VALUES($1,'manual',$2,'INR',5000,5000,'awaiting_payment','online') RETURNING id`, [a.accountId, run.contact_id]);
    await q(`INSERT INTO coupon_redemptions(account_id,coupon_id,order_id,contact_id,status) SELECT $1,id,$3,$4,$5 FROM coupons WHERE account_id=$1 AND code=$2`,
      [a.accountId, code, order, run.contact_id, status]);
  };
  /** The step as one worker runs it, from the run row that worker read. */
  const step = async (run: Record<string, unknown>, ...actions: unknown[]) => {
    const own = { ...run } as unknown as FlowRunRow;
    const result = await runActions({ db: databaseAdmin({ accountId: a.accountId, role: 'owner' }), run: own, nodeKey: 'act', channel: 'whatsapp',
      flowName: 'Gift', interpolate: async (t) => t, nodes: new Map() } as Parameters<typeof runActions>[0], (actions.length ? actions : [CODE]) as FlowAction[]);
    return { skipped: result.skipped.map((s) => s.reason), local: own.vars as Record<string, string> };
  };
  const vars = async (run: Record<string, unknown>) => (await q<{ vars: Record<string, string> }>('SELECT vars FROM flow_runs WHERE id=$1', [run.id]))[0].vars;
  const made = async (account = a.accountId) => q("SELECT code, value::int, max_redemptions, per_contact_limit, ends_at FROM coupons WHERE account_id=$1 AND auto_source='flow' ORDER BY created_at", [account]);

  it('makes one single-use code and saves it in the run, also when the step runs again', async () => {
    const before = (await made()).length;
    const run = await newRun();
    const first = await step(run);
    expect(first.skipped).toEqual([]);
    const code = (await vars(run)).gift;
    expect(code).toMatch(/^[A-Z0-9]{3,15}$/);
    expect(first.local.gift).toBe(code);
    expect((await vars(run)).kept).toBe('yes');
    const rows = (await made()).slice(before);
    expect(rows).toEqual([expect.objectContaining({ code, value: 2000, max_redemptions: 1, per_contact_limit: 1 })]);
    expect(Math.abs(new Date(rows[0].ends_at as string).getTime() - Date.now() - 24 * 3_600_000)).toBeLessThan(60_000);
    // Again with the row the first worker read (a retried job), and with the fresh one (the customer came back to the step).
    await step(run);
    await step((await q('SELECT * FROM flow_runs WHERE id=$1', [run.id]))[0]);
    expect((await vars(run)).gift).toBe(code);
    expect(await made()).toHaveLength(before + 1);
    // Two actions in one step are two codes; an ended code is replaced.
    await q("UPDATE coupons SET ends_at=now()-interval '1 day' WHERE account_id=$1 AND code=$2", [a.accountId, code]);
    await step(run, CODE, { ...CODE, var_key: 'second' });
    const after = await vars(run);
    expect(new Set([code, after.gift, after.second]).size).toBe(3);
  });

  it('gives two workers at the same moment one code', async () => {
    const before = (await made()).length;
    const run = await newRun();
    const both = await Promise.all([step(run), step(run)]);
    expect(await made()).toHaveLength(before + 1);
    expect(both.map((r) => r.local.gift)).toEqual([(await vars(run)).gift, (await vars(run)).gift]);
  });

  it('gives a contact who starts the flow again the same code until it ends, and none once it was used', async () => {
    const run = await newRun();
    const code = (await step(run)).local.gift;
    const before = (await made()).length;
    expect((await step(await again(run))).local.gift).toBe(code);
    // An order that was given up released the code: it works again, so it is sent again.
    await redeem(run, code, 'released');
    expect((await step(await again(run))).local.gift).toBe(code);
    await redeem(run, code, 'reserved');
    const used = await step(await again(run));
    expect(used).toMatchObject({ skipped: ['discount_code_used'] });
    expect(used.local.gift).toBeUndefined();
    // In the run that got it too: later messages show the variable empty, not a code that no longer works.
    const own = await step((await q('SELECT * FROM flow_runs WHERE id=$1', [run.id]))[0]);
    expect([own.skipped, own.local.gift, (await vars(run)).gift]).toEqual([['discount_code_used'], undefined, undefined]);
    expect(await made()).toHaveLength(before);
    // Another contact, another flow and another position are not this one; after its end there is a new code.
    const other = await newRun();
    expect((await step(await again(run, { contact: other.contact_id }))).local.gift).not.toBe(code);
    expect((await step(await again(run, { flow: other.flow_id }))).local.gift).not.toBe(code);
    await q("UPDATE coupons SET ends_at=now()-interval '1 minute' WHERE account_id=$1 AND code=$2", [a.accountId, code]);
    const fresh = await step(await again(run));
    expect(fresh.skipped).toEqual([]);
    expect(fresh.local.gift).not.toBe(code);
  });

  it('makes one code when the same contact runs the flow twice at the same moment', async () => {
    const run = await newRun();
    const runs = [run, ...await Promise.all([again(run), again(run), again(run)])];
    const before = (await made()).length;
    const got = await Promise.all(runs.map((r) => step(r)));
    expect(new Set(got.map((r) => r.local.gift)).size).toBe(1);
    expect(await made()).toHaveLength(before + 1);
  });

  it('gives no code without a contact, or when the plan has no storefront', async () => {
    const before = (await made()).length;
    const lost = await newRun();
    await q('UPDATE flow_runs SET contact_id=NULL WHERE id=$1', [lost.id]);
    expect((await step(lost)).skipped).toEqual(['discount_code_no_contact']);
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"storefront":false}','{}','test','x@example.invalid')`, [a.accountId]);
    try {
      expect((await step(await newRun())).skipped).toEqual(['discount_code_shop_off']);
      const { loadWorkspaceCapabilities } = await import('@/lib/flows/capabilities');
      expect(await loadWorkspaceCapabilities(a.users.owner.context)).toMatchObject({ commerce: true, couponCheckout: false });
    } finally { await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a.accountId]); }
    expect(await made()).toHaveLength(before);
  });

  it('keeps its own marks on the server, and the code out of the flow.completed webhook', async () => {
    const run = await newRun();
    const code = (await step(run)).local.gift;
    expect(Object.keys(await vars(run)).filter((k) => k.startsWith('_code:'))).toHaveLength(1);
    const ctx = a.users.viewer?.context ?? a.users.owner.context;
    const read = (projection: string, filters: unknown[] = [{ field: 'id', op: 'eq', value: run.id }]) =>
      executeQuery(validateQuery('flow_runs', { projection, filters } as Parameters<typeof validateQuery>[1], ctx, true), ctx, true);
    for (const projection of ['*', 'id,vars']) {
      const { data } = await read(projection);
      expect((data as { vars: unknown }[])[0].vars).toEqual({ kept: 'yes', gift: code });
    }
    const { GET } = await import('@/app/api/flows/[id]/runs/route');
    const list = await (await callRoute(GET, await signedRequest(a.users.owner, 'GET', `/api/flows/${run.flow_id}/runs`), { id: String(run.flow_id) })).json();
    expect(list.runs[0].vars).toEqual({ kept: 'yes' });
    await q("UPDATE flow_runs SET vars=vars || jsonb_build_object('text', 'Use ' || $2::text) WHERE id=$1", [run.id, code]);
    await q(`INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://hooks.example.test/x',$3,ARRAY['flow.completed'])`,
      [a.accountId, a.users.owner.userId, encrypt('test-only-secret')]);
    await withJobScope({ accountId: a.accountId, role: 'owner' }, () => endRun(databaseAdmin({ accountId: a.accountId, role: 'owner' }), String(run.id), 'completed', 'end'));
    const jobs = JSON.stringify(await q("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='webhook.delivery'", [a.accountId]));
    expect(jobs).toContain(String(run.id));
    expect(jobs).toContain('kept');
    expect(jobs).not.toContain(code);
    expect(jobs).not.toContain('_code:');
  });

  it('skips with a reason, and makes no code: switch off, checkout off, over 50 percent, ended run', async () => {
    const before = (await made()).length;
    vi.stubEnv('ONE_TIME_CODES_ENABLED', 'false');
    expect((await step(await newRun())).skipped).toEqual(['discount_code_off']);
    vi.stubEnv('ONE_TIME_CODES_ENABLED', 'true');
    expect((await step(await newRun(), { ...CODE, percent: 51 })).skipped).toEqual(['discount_code_invalid']);
    await q('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [a.accountId]);
    expect((await step(await newRun())).skipped).toEqual(['discount_code_shop_off']);
    await q('UPDATE commerce_settings SET checkout_enabled=true WHERE account_id=$1', [a.accountId]);
    const ended = await newRun();
    await q("UPDATE flow_runs SET status='completed', ended_at=now() WHERE id=$1", [ended.id]);
    expect((await step(ended)).skipped).toEqual(['run_ended']);
    expect(await made()).toHaveLength(before);
    expect(await made(b.accountId)).toHaveLength(0);
  });

  it('puts the code in an Instagram message later in the run, and never in the run log', async () => {
    const contactId = await person();
    const [{ id: ig }] = await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [a.accountId, `84${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], a.users.owner.userId]);
    await q('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)', [a.accountId, contactId, ig, `96${seed}`]);
    const [{ id: conversationId }] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id",
      [a.accountId, a.users.owner.userId, contactId, ig]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status) VALUES($1,$2,'customer','text','hi',$3,'sent')",
      [a.accountId, conversationId, `mid.in.${seed}`]);
    const [{ id: flowId }] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,entry_node_id,channel_scope)
      VALUES($1,$2,'Gift IG','active','manual','start','instagram') RETURNING id`, [a.accountId, a.users.owner.userId]);
    for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'act' }], ['act', 'actions', { actions: [CODE], next_node_key: 'say' }],
      ['say', 'send_message', { text: 'Your code: {{vars.gift}}', next_node_key: 'done' }], ['done', 'end', {}]] as const)
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, flowId, key, type, JSON.stringify(cfg)]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ recipient_id: `96${seed}`, message_id: `mid.${randomUUID()}` }), { status: 200, headers: { 'content-type': 'application/json' } })));
    await withJobScope({ accountId: a.accountId, role: 'owner' }, () => startFlowById({ accountId: a.accountId, userId: a.users.owner.userId, contactId, conversationId, flowId,
      message: { kind: 'text', text: 'hi', meta_message_id: `mid.start.${seed}` }, channel: 'instagram', entryLimit: false } as Parameters<typeof startFlowById>[0]));
    const [run] = await q<{ id: string; vars: Record<string, string> }>('SELECT id, vars FROM flow_runs WHERE flow_id=$1', [flowId]);
    expect(run.vars.gift).toMatch(/^[A-Z0-9]+$/);
    expect((await q("SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [conversationId])).map((m) => m.content_text)).toEqual([`Your code: ${run.vars.gift}`]);
    expect(JSON.stringify(await q('SELECT payload FROM flow_run_events WHERE flow_run_id=$1', [run.id]))).not.toContain(run.vars.gift);
  });

  it('lets only an admin add, change or copy the action; an agent may save the flow around it', async () => {
    const [{ id }] = await q<{ id: string }>("INSERT INTO flows(account_id,user_id,name,status,trigger_type,entry_node_id) VALUES($1,$2,'Draft','draft','manual','start') RETURNING id", [a.accountId, a.users.owner.userId]);
    const { PUT } = await import('@/app/api/flows/[id]/route');
    const { POST } = await import('@/app/api/flows/[id]/duplicate/route');
    const nodes = (action: unknown, text = 'Hello') => [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'act' }, position_x: 0, position_y: 0 },
      { node_key: 'act', node_type: 'actions', config: { actions: [action], next_node_key: 'say' }, position_x: 0, position_y: 0 },
      { node_key: 'say', node_type: 'send_message', config: { text, next_node_key: '' }, position_x: 0, position_y: 0 }];
    const ask = async (user: FixtureUser, method: string, path: string, body: object) => {
      const request = await signedRequest(user, method, path, body);
      setRouteHeader(request.headers, path);
      return request;
    };
    const save = async (user: FixtureUser, list: unknown) => (await callRoute(PUT, await ask(user, 'PUT', `/api/flows/${id}`, { nodes: list }), { id })).status;
    const copy = async (user: FixtureUser) => (await callRoute(POST, await ask(user, 'POST', `/api/flows/${id}/duplicate`, {}), { id })).status;
    expect(await save(a.users.agent, nodes(CODE))).toBe(403);
    expect(await save(a.users.owner, nodes(CODE))).toBe(200);
    expect(await save(a.users.agent, nodes(CODE, 'Hello there'))).toBe(200);
    expect(await save(a.users.agent, nodes({ ...CODE, percent: 50 }))).toBe(403);
    expect(await copy(a.users.agent)).toBe(403);
    expect(await copy(a.users.owner)).toBeLessThan(300);
    expect(await save(b.users.owner, nodes(CODE))).toBe(404);
    // With a custom role: admins of the shop, whatever their level in automation.
    try {
      await setCustomRole(a.users.agent, { base: 'admin', access: { automation: 'admin', shop: 'agent' } });
      expect(await save(a.users.agent, nodes({ ...CODE, percent: 50 }))).toBe(403);
      expect(await copy(a.users.agent)).toBe(403);
      expect(await save(a.users.agent, nodes(CODE, 'Hi'))).toBe(200);
      await setCustomRole(a.users.agent, { base: 'admin', access: { automation: 'agent', shop: 'admin' } });
      expect(await save(a.users.agent, nodes({ ...CODE, percent: 50 }))).toBe(200);
      expect(await copy(a.users.agent)).toBeLessThan(300);
    } finally { await setCustomRole(a.users.agent, null); }
  });
});
