// v3.2-a: a member with a custom role gets chats, chat text and phone numbers at the chats and contacts levels of that
// role, also in the other parts of the app (reports, calls, tasks, AI pages, flow runs, exports).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRange } from '@/lib/analytics/range';
import { pointChats } from '@/lib/analytics/point';
import { listCalls, parseCallFilter } from '@/lib/calls/call-list';
import { openRecording } from '@/lib/calls/recordings';
import { readTranscript } from '@/lib/calls/transcripts';
import { contactOverview } from '@/lib/contacts/profile';
import { getTicket, listTickets } from '@/lib/customer-tickets/core';
import { loadDashboardOperations } from '@/lib/dashboard/operations';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { encodeQuery } from '@/lib/data/transport';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationVisibleSql, SESSION_ROLE_SQL } from '@/lib/inbox/inbox-scope';
import { listChatLeads } from '@/lib/meta-ads/chat-leads';
import { listMessageLog } from '@/lib/reports/message-log';
import { listLeadTasks } from '@/lib/tasks/core';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { standingRole, type CustomBaseRole, type CustomRole } from './custom-roles';
import { AREAS } from './route-areas';
import { setRouteHeader } from './route-header';
import { clearSessionCacheForTests } from './session-cache';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: true, remaining: 1, reset: Date.now() + 1000, limit: 30 }),
}));
vi.mock('@/lib/billing/feature-gate', async (original) => ({
  ...(await original<typeof import('@/lib/billing/feature-gate')>()), requirePlanFeature: async () => undefined,
}));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: async () => undefined,
}));

/** Manage everywhere, except what is named. */
const everything = (but: CustomRole['access']) => ({ ...Object.fromEntries(AREAS.map((area) => [area, 'admin'])), ...but }) as CustomRole['access'];

describe.skipIf(!fixtureDatabaseUrls())('chats of a custom role outside the inbox, on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let member: FixtureUser;
  let a: string, chat: string, contact: string, phone: string, recorded: string, ticket: string, sent: string;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;

  async function give(baseRole: CustomBaseRole, access: CustomRole['access'], restricted: string[] = []) {
    const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access,restricted_permissions)
      VALUES(${a}::uuid,${`Role ${randomUUID().slice(0, 8)}`},${baseRole},${JSON.stringify(access)}::jsonb,${restricted}) RETURNING id::text AS id`;
    await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole, access })},custom_role_id=${role.id}::uuid
      WHERE account_id=${a}::uuid AND user_id=${member.userId}::uuid`;
    clearSessionCacheForTests();
  }
  async function call(user: FixtureUser, file: () => Promise<object>, url: string, params = {}, method = 'GET', body?: unknown) {
    const request = await signedRequest(user, method, url, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((await file() as Record<string, never>)[method], request, params);
    return { status: response.status, text: await response.text() };
  }
  /** Which places outside the inbox show the one chat (assigned to another member) to this member at this role. */
  async function seen(context: TenantContext): Promise<Record<string, boolean>> {
    const ctx = { ...context, userId: context.userId! };
    const range = parseRange({ preset: '7d' }, 'UTC');
    const inTenant = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx, work);
    const has = (value: unknown, needle: string) => JSON.stringify(value).includes(needle);
    const open = (work: Promise<unknown>) => work.then(() => true, () => false);
    return {
      profile: has((await contactOverview(ctx, contact))?.conversations, chat),
      messageLog: has(await inTenant((tx) => listMessageLog(tx, { accountId: a, masked: false }, { from: range.from, to: range.to, channel: null,
        whatsappConfigId: null, source: null, status: null, contactIds: null, cursor: null, limit: 50 })), sent),
      point: has(await inTenant((tx) => pointChats(tx, { accountId: a, userId: ctx.userId, role: ctx.role! }, range, { metric: 'new', group: 'channel', key: 'whatsapp' })), chat),
      operations: has(await loadDashboardOperations(ctx), chat),
      tasks: has(await inTenant((tx) => listLeadTasks(tx, a)), 'About the chat'),
      tickets: has(await inTenant((tx) => listTickets(tx, a)), ticket),
      ticket: await open(inTenant((tx) => getTicket(tx, a, ticket))),
      calls: has(await listCalls(ctx, parseCallFilter(new URLSearchParams())), recorded),
      recording: await open(openRecording(ctx, recorded)),
      transcript: await open(readTranscript(ctx, recorded)),
      chatLeads: has(await listChatLeads(ctx, {} as never), chat),
    };
  }
  const all = (value: boolean) => Object.fromEntries(['profile', 'messageLog', 'point', 'operations', 'tasks', 'tickets', 'ticket', 'calls', 'recording',
    'transcript', 'chatLeads'].map((key) => [key, value]));

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'role-chats' });
    member = pair.a.users.agent;
    ({ accountId: a, conversationId: chat, contactId: contact } = pair.a);
    const other = pair.a.users.admin.userId;
    phone = (await q('SELECT phone FROM contacts WHERE id=$1', [contact]))[0].phone;
    await q('UPDATE conversations SET assigned_agent_id=$2,created_at=now() WHERE id=$1', [chat, other]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')
      ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'`, [a]);
    await q(`INSERT INTO tasks(account_id,contact_id,conversation_id,about_chat,kind,title,created_by) VALUES($1,$2,$3,true,'manual','About the chat',$4)`, [a, contact, chat, other]);
    ticket = await id(`INSERT INTO tickets(account_id,contact_id,conversation_id,number,subject,created_by) VALUES($1,$2,$3,1,'Broken',$4)`, [a, contact, chat, other]);
    recorded = await id(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,contact_id,conversation_id,meta_call_id,direction,status,answered_by,started_at,accepted_at,ended_at,last_event_at)
      VALUES($1,$2,$3,$4,$5,'inbound','completed',$6,now(),now(),now(),now())`, [a, pair.a.whatsappConfigId, contact, chat, `wacid.role.${randomUUID()}`, other]);
    await q("INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) VALUES($1,$2,$3,'ready','audio/webm')", [a, recorded, other]);
    await q(`INSERT INTO ad_referrals(account_id,contact_id,conversation_id,wa_message_id,source_type,source_id) VALUES($1,$2,$3,'wamid.role','ad','120')`, [a, contact, chat]);
    sent = await id(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,message_id,created_at)
      VALUES($1,$2,'agent','text','our reply','sent',$3,now() - interval '1 hour')`, [a, chat, `wamid.role.${randomUUID()}`]);
    await q(`INSERT INTO ai_reply_events(account_id,conversation_id,contact_id,outcome,reason,customer_text,reply_text)
      VALUES($1,$2,$3,'replied','answered','customer secret','our reply')`, [a, chat, contact]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('CUSTOMER_TICKETS_ENABLED', 'true');
    await q("UPDATE account_memberships SET custom_role_id=NULL,role='agent',mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2", [a, member.userId]);
    await q('DELETE FROM account_roles WHERE account_id=$1', [a]);
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a]);
    clearSessionCacheForTests();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('shows chats at the chats level wherever another area shows them', async () => {
    const at = (role: 'admin' | 'agent' | 'viewer') => seen({ accountId: a, userId: member.userId, role });
    // Members without a custom role, as before.
    expect(await seen({ accountId: a, userId: pair.a.users.admin.userId, role: 'admin' })).toEqual(all(true));
    expect(await seen({ accountId: a, userId: pair.a.users.owner.userId, role: 'owner' })).toEqual(all(true));
    expect(await at('agent')).toEqual(all(false));
    // Manage in the area of the request, less in chats.
    for (const chats of ['agent', 'viewer', 'none'] as const) {
      await give('admin', everything({ chats }));
      expect(await at('admin'), chats).toEqual(all(false));
    }
    await give('admin', everything({ chats: 'admin' }));
    expect(await at('admin')).toEqual(all(true));
    // Also where the area itself is only View.
    expect(await at('viewer')).toEqual(all(true));
  });

  it('keeps the member\'s numbers and hidden messages limited, and leaves work without a role an owner', async () => {
    const role = async (context: TenantContext) => (await withTenant(context, (tx) => tx.$queryRawUnsafe<{ role: string }[]>(`SELECT ${SESSION_ROLE_SQL} AS role`)))[0].role;
    const context = { accountId: a, userId: member.userId };
    for (const [chats, expected] of [['admin', 'admin'], ['agent', 'agent'], ['viewer', 'viewer'], ['none', 'viewer']] as const) {
      await give('admin', everything({ chats }));
      expect(await role({ ...context, role: 'admin' })).toBe(expected);
      expect(await role(context)).toBe('owner');
    }
    await give('agent', { chats: 'agent' });
    expect(await role({ ...context, role: 'viewer' })).toBe('agent');
    for (const user of Object.values(pair.a.users)) if (user !== member) expect(await role({ accountId: a, userId: user.userId, role: user.role })).toBe(user.role);

    // A member limited to no number at all, with Manage in reports.
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a, member.userId]);
    await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a]);
    try {
      await give('admin', everything({ chats: 'agent' }));
      expect(await seen({ ...context, role: 'admin' })).toEqual(all(false));
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='assigned_or_team' WHERE account_id=$1", [a]);
    }
  });

  it('looks the role up once for a query, not once for a chat', async () => {
    const plan = await withTenant({ accountId: a, userId: member.userId, role: 'agent' }, (tx) => tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN SELECT c.id FROM conversations c WHERE c.account_id=app_account_id() AND ${conversationVisibleSql('c')}`));
    const lines = plan.map((row) => row['QUERY PLAN']);
    const lookups = lines.flatMap((line, i) => (/account_memberships srm|on account_memberships srm/.test(line) ? [i] : []));
    expect(lookups.length).toBeGreaterThan(0);
    for (const at of lookups) {
      const parent = lines.slice(0, at).findLast((line) => /^\s*(InitPlan|SubPlan)/.test(line));
      expect(parent, lines.join('\n')).toMatch(/InitPlan/);
    }
  });

  it('gives the message log file only with Manage in chats', async () => {
    const list = () => call(member, () => import('@/app/api/analytics/message-log/export/route'), '/api/analytics/message-log/export');
    const ask = () => call(member, () => import('@/app/api/analytics/message-log/export/route'), '/api/analytics/message-log/export', {}, 'POST', { preset: '7d', include_text: true });
    const run = await id("INSERT INTO report_runs(account_id,kind,format,requested_by,status,params) VALUES($1,'message_log','csv',$2,'queued','{\"from\":\"2026-10-01\",\"to\":\"2026-10-07\",\"timezone\":\"UTC\"}')", [a, pair.a.users.admin.userId]);
    const download = (user = member) => call(user, () => import('@/app/api/analytics/reports/[id]/download/route'), `/api/analytics/reports/${run}/download`, { id: run });
    for (const chats of ['none', 'viewer', 'agent'] as const) {
      await give('admin', everything({ chats }));
      expect([(await list()).status, (await ask()).status, (await download()).status], chats).toEqual([403, 403, 403]);
    }
    await give('admin', everything({}));
    // 409: allowed, but this run has no file yet.
    expect([(await list()).status, (await download()).status, (await download(pair.a.users.admin)).status]).toEqual([200, 409, 409]);
  });

  it('gives the customers\' messages of the AI pages only with the right level of chats', async () => {
    const event = (await q('SELECT id FROM ai_reply_events WHERE account_id=$1', [a]))[0].id;
    const pages = async (user = member) => [
      await call(user, () => import('@/app/api/ai/activity/route'), '/api/ai/activity'),
      await call(user, () => import('@/app/api/ai/activity/[id]/route'), `/api/ai/activity/${event}`, { id: event }),
      await call(user, () => import('@/app/api/ai/quality/dashboard/route'), '/api/ai/quality/dashboard'),
    ];
    const unanswered = async (user = member) => (await call(user, () => import('@/app/api/ai/unanswered/route'), '/api/ai/unanswered')).status;
    for (const chats of ['none', 'agent'] as const) {
      await give('admin', everything({ chats }));
      expect((await pages()).map((page) => page.status), chats).toEqual([403, 403, 403]);
      expect(await unanswered()).toBe(chats === 'none' ? 403 : 200);
    }
    await give('admin', everything({}));
    expect((await pages()).map((page) => [page.status, page.text.includes('customer secret')])).toEqual([[200, true], [200, true], [200, true]]);
    expect((await pages()).slice(0, 2).every((page) => page.text.includes(phone))).toBe(true);
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a, member.userId]);
    clearSessionCacheForTests();
    expect((await pages()).map((page) => [page.status, page.text.includes(phone)])).toEqual([[200, false], [200, false], [200, false]]);
    expect((await pages(pair.a.users.admin)).slice(0, 2).every((page) => page.text.includes(phone))).toBe(true);
    expect(await unanswered(pair.a.users.agent)).toBe(200);
  });

  it('shows the flow runs of the chats a custom member may see; plain members keep every run', async () => {
    const { flows: flow, flow_runs: run } = pair.a.ids;
    const runs = async (user = member) => [
      (await call(user, () => import('@/app/api/flows/[id]/runs/route'), `/api/flows/${flow}/runs`, { id: flow })).text.includes(run),
      (await call(user, () => import('@/app/api/flows/[id]/runs/[runId]/route'), `/api/flows/${flow}/runs/${run}`, { id: flow, runId: run })).status,
    ];
    expect(await runs()).toEqual([true, 200]);
    expect(await runs(pair.a.users.viewer)).toEqual([true, 200]);
    for (const chats of ['none', 'agent'] as const) {
      await give('admin', everything({ chats }));
      expect(await runs(), chats).toEqual([false, 404]);
    }
    await give('admin', everything({}));
    expect(await runs()).toEqual([true, 200]);
  });

  it('restarts, stops and moves only the runs of the chats a custom member may see; plain members keep every run', async () => {
    const flow = randomUUID(), from = randomUUID(), to = randomUUID(), failed = randomUUID(), active = randomUUID();
    const owner = pair.a.users.owner.userId;
    const nodes = JSON.stringify([{ node_key: 'ask', node_type: 'collect_input', config: { prompt_text: 'Name?', var_key: 'name' } }]);
    await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id) VALUES($1,$2,$3,'Hidden runs','draft','keyword','{}','ask')", [flow, a, owner]);
    for (const [version, number] of [[from, 1], [to, 2]] as const)
      await q(`INSERT INTO flow_versions(id,account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes)
        VALUES($1,$2,$3,$4,'keyword','{}','ask','{}','whatsapp',$5)`, [version, a, flow, number, nodes]);
    await q("UPDATE flows SET status='active',published_version_id=$2 WHERE id=$1", [flow, to]);
    const params = { id: flow };
    const act = {
      replay: () => call(member, () => import('@/app/api/flows/[id]/runs/[runId]/replay/route'), `/api/flows/${flow}/runs/${failed}/replay`, { ...params, runId: failed }, 'POST', {}),
      migrate: () => call(member, () => import('@/app/api/flows/[id]/runs/migrate/route'), `/api/flows/${flow}/runs/migrate`, params, 'POST', { from_version_id: from }),
      cancel: (body: object) => call(member, () => import('@/app/api/flows/[id]/runs/cancel/route'), `/api/flows/${flow}/runs/cancel`, params, 'POST', body),
    };
    const reset = async () => {
      await q('DELETE FROM flow_runs WHERE flow_id=$1', [flow]);
      await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,flow_version_id,ended_at,end_reason,last_advanced_at)
        VALUES($1,$2,$3,$4,$5,$6,'failed','ask',$7,now(),'send_text_failed',now() - interval '1 hour')`, [failed, a, flow, owner, contact, chat, from]);
      await q(`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload) VALUES($1,$2,'error','ask','{"reason":"send_text_failed"}')`, [a, failed]);
    };
    // The chat has at most one active run, so the active one replaces the failed one.
    const activate = () => q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,flow_version_id,last_advanced_at)
      VALUES($1,$2,$3,$4,$5,$6,'active','ask',$7,now() - interval '1 hour')`, [active, a, flow, owner, contact, chat, from]);
    const row = async (run: string) => (await q('SELECT status,flow_version_id::text AS version FROM flow_runs WHERE id=$1', [run]))[0];
    await q("UPDATE flow_runs SET status='completed',ended_at=now() WHERE conversation_id=$1 AND status='active'", [chat]);

    for (const chats of ['none', 'agent'] as const) {
      await give('admin', everything({ chats }));
      await reset();
      expect((await act.replay()).status, chats).toBe(404);
      expect(await row(failed)).toEqual({ status: 'failed', version: from });
      await activate();
      expect(JSON.parse((await act.migrate()).text), chats).toEqual({ migrated: 0, left: [], to_version: 2 });
      for (const body of [{ run_id: active }, { version_id: from }]) expect(JSON.parse((await act.cancel(body)).text), chats).toEqual({ cancelled: 0 });
      expect(await row(active)).toEqual({ status: 'active', version: from });
    }
    expect(await q("SELECT 1 FROM jobs WHERE type='flow.replay' AND payload->>'runId'=$1", [failed])).toHaveLength(0);

    /** The run is theirs to see: everything works. */
    const works = async () => {
      await reset();
      const replayed = await act.replay();
      expect(replayed.status, replayed.text).toBe(202);
      await reset();
      await activate();
      expect(JSON.parse((await act.migrate()).text)).toMatchObject({ migrated: 1, left: [] });
      expect(JSON.parse((await act.cancel({ run_id: active })).text)).toEqual({ cancelled: 1 });
    };
    await give('admin', everything({}));
    await works();
    // A plain admin, limited in no way.
    await q("UPDATE account_memberships SET custom_role_id=NULL,role='admin' WHERE account_id=$1 AND user_id=$2", [a, member.userId]);
    clearSessionCacheForTests();
    await works();
  });

  it('masks every number of an order for a masked member, and never saves one back', async () => {
    const other = `+9198${String(Date.now()).slice(-8)}`;
    const address = { name: 'Asha', phone: other, line1: '12 MG Road', line2: null, city: 'Bengaluru', state: 'Karnataka', state_code: 'KA', postal_code: '560001', country: 'IN', instructions: null };
    const order = await id(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,shipping_address)
      VALUES($1,'storefront',$2,'INR',1000,0,0,true,1000,'confirmed',now(),$3)`, [a, contact, address]);
    const route = () => import('@/app/api/commerce/orders/[id]/route');
    const at = (method: string, body?: unknown) => call(member, route, `/api/commerce/orders/${order}`, { id: order }, method, body);
    const both = async () => [await at('GET'), await at('PATCH', { note: 'ring the bell' })];
    for (const answer of await both()) {
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text).order).toMatchObject({ contact: { phone }, shipping_address: address });
    }
    const hidden = async () => {
      for (const answer of await both()) {
        expect(answer.status, answer.text).toBe(200);
        for (const number of [phone, other]) expect(answer.text).not.toContain(number.replace(/^\+/, ''));
        expect(JSON.parse(answer.text).order.shipping_address).toEqual({ ...address, phone: expect.stringMatching(/^\+91 98•+\d{3}$/) });
      }
      const shown = JSON.parse((await at('GET')).text).order;
      // What they see cannot come back: an order takes a status, a note and tags only.
      expect((await at('PATCH', { note: 'x', shipping_address: shown.shipping_address })).status).toBe(400);
      expect((await q('SELECT shipping_address FROM orders WHERE id=$1', [order]))[0].shipping_address).toEqual(address);
    };
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a, member.userId]);
    clearSessionCacheForTests();
    await hidden();
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [a, member.userId]);
    await give('admin', everything({ chats: 'none', contacts: 'none' }));
    await hidden();
  });

  it('needs contacts for lists of customers, and Manage in contacts to send them to another service', async () => {
    const none = randomUUID();
    const lists = async () => [
      await call(member, () => import('@/app/api/commerce/orders/export/route'), '/api/commerce/orders/export'),
      await call(member, () => import('@/app/api/whatsapp/forms/[id]/responses/route'), `/api/whatsapp/forms/${none}/responses`, { id: none }),
      await call(member, () => import('@/app/api/web-forms/[id]/responses/route'), `/api/web-forms/${none}/responses`, { id: none }),
      await call(member, () => import('@/app/api/integrations/indiamart/leads/route'), '/api/integrations/indiamart/leads'),
    ].map((answer) => answer.status);
    const sends = async () => [
      await call(member, () => import('@/app/api/integrations/crm/[provider]/connect/route'), '/api/integrations/crm/hubspot/connect', { provider: 'hubspot' }, 'POST', {}),
      await call(member, () => import('@/app/api/integrations/crm/[provider]/backfill/route'), '/api/integrations/crm/hubspot/backfill', { provider: 'hubspot' }, 'POST', {}),
      await call(member, () => import('@/app/api/integrations/email-tools/mailchimp/route'), '/api/integrations/email-tools/mailchimp', {}, 'POST', {}),
      await call(member, () => import('@/app/api/integrations/google-sheets/connect/route'), '/api/integrations/google-sheets/connect', {}, 'POST', {}),
      await call(member, () => import('@/app/api/integrations/clevertap/route'), '/api/integrations/clevertap', {}, 'POST', {}),
      await call(member, () => import('@/app/api/integrations/clevertap/route'), '/api/integrations/clevertap', {}, 'PATCH', {}),
      await call(member, () => import('@/app/api/integrations/clevertap/send-all/route'), '/api/integrations/clevertap/send-all', {}, 'POST'),
      await call(member, () => import('@/app/api/integrations/clevertap/secret/route'), '/api/integrations/clevertap/secret', {}, 'POST'),
    ].map((answer) => answer.status);
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    vi.stubEnv('INDIAMART_ENABLED', 'true');
    vi.stubEnv('CRM_BACKFILL_ENABLED', 'true');
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    vi.stubEnv('CLEVERTAP_ENABLED', 'true');
    await give('admin', everything({ chats: 'none', contacts: 'none' }));
    expect(await lists()).toEqual([403, 403, 403, 403]);
    expect(await sends()).toEqual(Array(8).fill(403));
    await give('admin', everything({ contacts: 'viewer' }));
    expect(await lists()).toEqual([200, 404, 404, 200]);
    expect(await sends()).toEqual(Array(8).fill(403));
    // Disconnecting stops the sending, so it needs the settings only.
    expect((await call(member, () => import('@/app/api/integrations/clevertap/route'), '/api/integrations/clevertap', {}, 'DELETE')).status).toBe(200);
    await give('admin', everything({}));
    expect(await sends()).not.toContain(403);
  });

  it('keeps the customer\'s message of a waiting automation to members with Manage in chats', async () => {
    const waiting = pair.a.ids.automation_pending_executions;
    await q(`UPDATE automation_pending_executions SET context='{"message_text":"customer secret"}' WHERE id=$1`, [waiting]);
    const read = async () => (await call(member, () => import('@/app/api/crm/[resource]/route'),
      encodeQuery({ operation: 'select', resource: 'automation_pending_executions', projection: 'id,context', filters: [] }).url, { resource: 'automation-pending-executions' })).text;
    expect(await read()).toContain('customer secret');
    await give('admin', everything({ chats: 'none' }));
    expect(await read()).not.toContain('customer secret');
    // An answer a flow collected, without the message itself.
    await q(`UPDATE automation_pending_executions SET context=jsonb_build_object('conversation_id',$2::text,'vars','{"name":"customer secret"}'::jsonb) WHERE id=$1`, [waiting, pair.a.conversationId]);
    expect(await read()).not.toContain('customer secret');
    await give('admin', everything({}));
    expect(await read()).toContain('customer secret');
  });

  it('masks phone conditions of routing rules without contacts, and never saves a masked value', async () => {
    vi.stubEnv('ROUTING_V2_ENABLED', 'true');
    const list = () => import('@/app/api/inbox/routing-rules/route'), one = () => import('@/app/api/inbox/routing-rules/[id]/route');
    const conditions = { contact_fields: [{ field: 'phone', op: 'starts_with', value: '919812345678' }, { field: 'city', op: 'equals', value: 'pune' }] };
    const rule = await id("INSERT INTO routing_rules(account_id,name,conditions,assign_to) VALUES($1,'Phone',$2,$3)", [a, JSON.stringify(conditions), JSON.stringify({ mode: 'member', user_id: pair.a.users.owner.userId })]);
    const stored = async () => (await q('SELECT name,enabled,conditions FROM routing_rules WHERE id=$1', [rule]))[0];
    const url = `/api/inbox/routing-rules/${rule}`;
    const put = (body: object) => call(member, one, url, { id: rule }, 'PUT', body);
    await give('admin', everything({ contacts: 'none' }));
    const read = await call(member, list, '/api/inbox/routing-rules');
    expect(read.status).toBe(200);
    expect(read.text).not.toContain('919812345678');
    const shown = JSON.parse(read.text).rules.find((r: { id: string }) => r.id === rule);
    expect(shown.conditions.contact_fields[1].value).toBe('pune');
    // Sent back as read, the rule can be renamed and turned off, and keeps its number.
    const renamed = await put({ ...shown, name: 'Renamed', enabled: false });
    expect(renamed.status).toBe(200);
    expect(renamed.text).not.toContain('919812345678');
    expect(await stored()).toEqual({ name: 'Renamed', enabled: false, conditions });
    // Any other change, also taking the number out, is refused; so is a new rule with one.
    for (const contact_fields of [[shown.conditions.contact_fields[0]], [{ field: 'phone', op: 'equals', value: '91' }], []]) {
      const refused = await put({ ...shown, conditions: { contact_fields } });
      expect([refused.status, JSON.parse(refused.text).code]).toEqual([403, 'conditions_masked']);
    }
    expect((await call(member, list, '/api/inbox/routing-rules', {}, 'POST', { ...shown, name: 'Copy' })).status).toBe(403);
    expect((await call(member, list, '/api/inbox/routing-rules', {}, 'POST', { ...shown, name: 'City', conditions: { contact_fields: [conditions.contact_fields[1]] } })).status).toBe(201);
    const sorted = await call(member, () => import('@/app/api/inbox/routing-rules/reorder/route'), '/api/inbox/routing-rules/reorder', {}, 'POST',
      { ids: (await q('SELECT id::text AS id FROM routing_rules WHERE account_id=$1', [a])).map((r) => r.id) });
    expect([sorted.status, sorted.text.includes('919812345678')]).toEqual([200, false]);
    expect((await stored()).conditions).toEqual(conditions);
    // With contacts the whole number is there.
    await give('admin', everything({}));
    expect((await call(member, list, '/api/inbox/routing-rules')).text).toContain('919812345678');
    expect((await put({ ...shown, conditions })).status).toBe(200);
  });

  it('masks numbers everywhere without contacts, and refuses the form answers export to a masked member', async () => {
    await give('admin', everything({ chats: 'none', contacts: 'none' }));
    const leads = await call(member, () => import('@/app/api/calls/route'), '/api/calls');
    expect(leads.status).toBe(200);
    const { resolvePhoneMask } = await import('@/lib/inbox/masking-apply');
    for (const role of ['admin', 'agent', 'viewer'] as const) expect(await resolvePhoneMask({ accountId: a, userId: member.userId, role })).toBe(true);
    const exported = () => call(member, () => import('@/app/api/whatsapp/forms/[id]/responses/export/route'), `/api/whatsapp/forms/${randomUUID()}/responses/export`, { id: randomUUID() });
    await give('admin', everything({}));
    expect((await exported()).status).toBe(404);
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a, member.userId]);
    clearSessionCacheForTests();
    expect((await exported()).status).toBe(403);
  });
});
