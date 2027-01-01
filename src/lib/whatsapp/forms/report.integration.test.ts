// Backlog 180 on PostgreSQL: the link from a form session to its message, the figures of the report, who may see them, and the
// segment condition "WhatsApp form".
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseRange } from '@/lib/analytics/range';
import { assertFilterReferences, compileAudienceFilter, parseAudienceFilter } from '@/lib/audience/filter';
import { contactInSegment } from '@/lib/audience/membership';
import { createSegment, previewAudience, segmentCards, segmentContacts, updateSegment } from '@/lib/audience/segments';
import { createCampaign } from '@/lib/broadcasts/create-campaign';
import { exportContactsCsv } from '@/lib/audience/export';
import { previewCampaignAudience, recordEmailConsent } from '@/lib/commerce/email-campaigns';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { ALL_CAPABILITIES } from '@/lib/flows/node-registry';
import { publishFlow } from '@/lib/flows/versions';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { formReport } from './report';
import { linkFormSends, templateFlowTokens } from './send';
import { completeFormSession, createFormSession } from './sessions';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture;
const metaFlow = `flow-${randomUUID()}`;
const DEFINITION = { version: 1, screens: [
  { id: 'SCREEN_1', title: 'Contact', button_label: 'Next', fields: [{ id: 'name', type: 'short_text', label: 'Name', required: true }] },
  { id: 'SCREEN_2', title: 'Notes', button_label: 'Next', fields: [{ id: 'note', type: 'short_text', label: 'Note' }] },
  { id: 'SCREEN_3', title: 'Size', button_label: 'Send', fields: [{ id: 'size', type: 'short_text', label: 'Size', required: true }] },
] };

async function form(t: TenantFixture, options: { endpoint?: boolean; kind?: string; flow?: string } = {}): Promise<string> {
  return (await q<{ id: string }>(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,uses_endpoint,system_kind,meta_flow_id,status)
    VALUES($1,$2,$3,'OTHER',$4::jsonb,$5,$6,$7,'published') RETURNING id`,
  [t.accountId, t.context.userId, `Form ${randomUUID()}`, JSON.stringify(DEFINITION), options.endpoint ?? false, options.kind ?? null, options.flow ?? null]))[0].id;
}
let phones = 0;
async function person(t: TenantFixture, assigned: string | null = null) {
  const contact = (await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
    [t.accountId, t.context.userId, 'Someone', `1415777${String(phones++).padStart(4, '0')}`]))[0].id;
  const chat = (await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [t.accountId, t.context.userId, contact, t.whatsappConfigId, assigned]))[0].id;
  return { contact, chat };
}
interface Sent { to?: { contact: string; chat: string }; status?: string | null; hoursAgo?: number; at?: string; tookMinutes?: number; linked?: boolean; ownChat?: boolean; answers?: unknown }
/** One form sent, as the send paths leave it: a session, its message in the chat, and the link between them. */
async function send(t: TenantFixture, formId: string, s: Sent = {}) {
  const to = s.to ?? await person(t);
  const wamid = `wamid.${randomUUID()}`;
  const at = s.at ?? new Date(Date.now() - (s.hoursAgo ?? 48) * 3_600_000).toISOString();
  if (s.status !== null && s.linked !== false)
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status) VALUES($1,$2,'bot','interactive','Form',$3,$4)`,
      [t.accountId, to.chat, wamid, s.status ?? 'sent']);
  await q(`INSERT INTO whatsapp_form_sessions(account_id,flow_token,form_id,contact_id,conversation_id,created_at,expires_at,whatsapp_message_id,sent_at,completed_at,answers)
    VALUES($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz + interval '30 days',$7,$8::timestamptz,$6::timestamptz + make_interval(mins => $9::int),$10::jsonb)`,
  [t.accountId, randomUUID().replaceAll('-', '').repeat(2), formId, to.contact, s.ownChat === false ? null : to.chat, at,
    s.linked === false ? null : wamid, s.linked === false ? null : at, s.tookMinutes ?? null, JSON.stringify(s.answers ?? {})]);
  return to;
}
const report = (ctx: TenantContext, formId: string, input: Parameters<typeof parseRange>[0] = { preset: '30d' }, zone = 'Asia/Kolkata') =>
  withTenant(ctx, (tx) => formReport(tx, ctx.accountId, formId, parseRange(input, zone)));
const members = (t: TenantFixture, condition: Record<string, unknown>, among: string[]) => withTenant(t.users.agent.context, async (tx) =>
  (await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text FROM contacts c WHERE ${compileAudienceFilter(t.accountId, parseAudienceFilter({ conditions: [{ field: 'form_status', ...condition }] }))}`)
    .map((row) => row.id).filter((id) => among.includes(id)).sort());

describe.skipIf(!fixtureDatabaseUrls())('form reports on PostgreSQL (backlog 180)', { timeout: 120_000 }, () => {
  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'form-report' })); }, 120_000);
  beforeEach(() => { vi.stubEnv('FORM_REPORTS_ENABLED', 'true'); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a && b) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('links a session to its message once, only while the switch is on and only in its own workspace', async () => {
    const id = await form(a, { flow: metaFlow });
    const tokens = await templateFlowTokens({ accountId: a.accountId, buttons: [{ type: 'FLOW', flow_id: metaFlow }], contactId: a.contactId, conversationId: null });
    const row = async () => (await q<{ whatsapp_message_id: string | null; sent_at: Date | null }>('SELECT whatsapp_message_id,sent_at FROM whatsapp_form_sessions WHERE form_id=$1', [id]))[0];
    vi.stubEnv('FORM_REPORTS_ENABLED', '');
    await linkFormSends(a.accountId, tokens, 'wamid.off');
    vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
    await linkFormSends(b.accountId, tokens, 'wamid.other');
    await linkFormSends(a.accountId, tokens, null);
    await linkFormSends(a.accountId, undefined, 'wamid.none');
    expect(await row()).toEqual({ whatsapp_message_id: null, sent_at: null });
    await linkFormSends(a.accountId, tokens, 'wamid.first');
    const first = await row();
    expect(first).toMatchObject({ whatsapp_message_id: 'wamid.first', sent_at: expect.any(Date) });
    await linkFormSends(a.accountId, tokens, 'wamid.first');
    expect(await row()).toEqual(first);
    await linkFormSends(a.accountId, tokens, 'wamid.retried');
    expect((await row()).whatsapp_message_id).toBe('wamid.retried');
  });

  it('counts each accepted send, its status, its completion and the median time', async () => {
    const id = await form(a);
    const twice = await send(a, id, { status: 'read' });
    await send(a, id, { to: twice, status: 'sent', tookMinutes: 10 }); // the same form again: two sends, one person; completed counts as read
    await send(a, id, { status: 'delivered' });
    await send(a, id, { status: 'read', tookMinutes: 2, ownChat: false }); // a campaign: no chat on the session
    await send(a, id, { status: 'read', tookMinutes: 60 * 5 });
    await send(a, id, { status: 'failed' });
    await send(a, id, { status: null }); // its chat message was deleted
    await send(a, id, { linked: false });
    await send(a, id, { hoursAgo: 24 * 60 }); // before the period
    await send(a, await form(a)); // another form
    expect(await report(a.context, id)).toEqual({ sent: 6, delivered: 5, read: 4, completed: 3, failed: 1, statusUnknown: 1, people: 5, peopleCompleted: 3,
      medianSeconds: 600, screens: null, unlinked: 1, limited: false });
    expect(await report(a.context, await form(a))).toMatchObject({ sent: 0, completed: 0, medianSeconds: null });
  });

  it('counts by the day of the workspace, not of UTC', async () => {
    const id = await form(a);
    await send(a, id, { at: '2026-12-09T19:00:00Z' }); // 10 December, 00:30 in India
    const day = (from: string, zone?: string) => report(a.context, id, { from, to: from }, zone).then((r) => r!.sent);
    expect([await day('2026-12-09'), await day('2026-12-10'), await day('2026-12-09', 'UTC')]).toEqual([0, 1, 1]);
  });

  it('shows the answered screens only for a form that sends them to us, and none for a screen that proves nothing', async () => {
    const id = await form(a, { endpoint: true });
    await send(a, id, { status: 'read' });
    await send(a, id, { status: 'read', answers: { name: 'A' } });
    await send(a, id, { status: 'read', answers: { name: 'A', note: 'x' } });
    await send(a, id, { status: 'read', answers: { name: 'A', size: 'M' }, tookMinutes: 1 });
    expect((await report(a.context, id))!.screens).toEqual([{ title: 'Contact', answered: 3 }, { title: 'Notes', answered: null }]);
  });

  it('knows no form of another workspace, no system form and no deleted one', async () => {
    const id = await form(a);
    await send(a, id);
    expect(await report(b.context, id)).toBeNull();
    expect(await report(a.context, await form(a, { kind: 'date_picker' }))).toBeNull();
    await q('DELETE FROM whatsapp_forms WHERE id=$1', [id]);
    expect(await report(a.context, id)).toBeNull();
    expect(await q('SELECT 1 FROM whatsapp_form_sessions WHERE form_id=$1', [id])).toHaveLength(0);
  });

  it('shows a member only the forms of the chats they may see', async () => {
    const id = await form(a);
    const agent = a.users.agent;
    await send(a, id, { to: await person(a), tookMinutes: 1 });
    const noNumber = await person(a);
    await q('UPDATE conversations SET whatsapp_config_id=NULL WHERE id=$1', [noNumber.chat]);
    await send(a, id, { to: noNumber, ownChat: false }); // no number: only for members without a limit
    await send(a, id, { to: await person(a, a.users.admin.userId) });
    await send(a, id, { status: null, ownChat: false }); // no chat known at all
    expect(await report(agent.context, id)).toMatchObject({ sent: 4, limited: false, unlinked: 0 });
    try {
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
      expect(await report(agent.context, id)).toMatchObject({ sent: 0, completed: 0, limited: true, unlinked: null });
      await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [a.accountId, agent.userId, a.whatsappConfigId]);
      expect(await report(agent.context, id)).toMatchObject({ sent: 2, completed: 1, limited: true });
      expect(await report(a.users.admin.context, id)).toMatchObject({ sent: 4, limited: false });
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned')
        ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned'`, [a.accountId]);
      expect(await report(agent.context, id)).toMatchObject({ sent: 2, limited: true });
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
      await setCustomRole(agent, { base: 'admin', access: { automation: 'admin', chats: 'none' } });
      expect(await report({ ...agent.context, role: 'admin' }, id)).toMatchObject({ sent: 0, limited: true });
    } finally {
      await setCustomRole(agent, null);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
    }
  });

  it('finds who completed a form, and who did not within the waiting time', async () => {
    const id = await form(a);
    const done = await send(a, id, { hoursAgo: 72 });
    await send(a, id, { to: done, hoursAgo: 48, tookMinutes: 5 });
    const waiting = await send(a, id, { hoursAgo: 30 });
    const justGotIt = await send(a, id, { hoursAgo: 23 });
    const again = await send(a, id, { hoursAgo: 72 });
    await send(a, id, { to: again, hoursAgo: 1, linked: false }); // sent again now; whether it went out is not known
    const failed = await send(a, id, { status: 'failed' });
    const unknown = await send(a, id, { linked: false });
    const never = await person(a);
    const all = [done, waiting, justGotIt, again, failed, unknown, never].map((p) => p.contact);
    const notCompleted = { formId: id, op: 'not_completed', waitHours: 24 };
    expect(await members(a, { formId: id, op: 'completed' }, all)).toEqual([done.contact]);
    expect(await members(a, notCompleted, all)).toEqual([waiting.contact]);
    expect(await members(a, { ...notCompleted, waitHours: 48 }, all)).toEqual([]);
    expect(await members(b, notCompleted, all)).toEqual([]);

    // A segment keeps following: a completion takes the person out.
    const segment = await createSegment(a.users.agent.context, { name: `Not completed ${id}`, filter: { conditions: [{ field: 'form_status', ...notCompleted }] } });
    const inSegment = () => withTenant(a.context, (tx) => contactInSegment(tx, a.accountId, segment.id, waiting.contact));
    expect(await inSegment()).toBe(true);
    vi.stubEnv('FORM_REPORTS_ENABLED', '');
    expect(await inSegment()).toBeNull();
    expect(await members(a, notCompleted, all)).toEqual([]);
    expect(await members(a, { formId: id, op: 'completed' }, all)).toEqual([]);
    vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
    const session = await withTenant(a.context, (tx) => createFormSession(tx, { accountId: a.accountId, formId: id, contactId: waiting.contact, ttlHours: 72 }));
    await withTenant(a.context, (tx) => completeFormSession(tx, a.accountId, session.sessionId));
    expect(await inSegment()).toBe(false);
  });

  it('tells a member who may see only some chats nothing by the condition: no count, segment, people, export or campaign', async () => {
    const id = await form(a), agent = a.users.agent;
    const waiting = await send(a, id);
    const filter = { conditions: [{ field: 'form_status', formId: id, op: 'not_completed', waitHours: 24 }] };
    const plain = { conditions: [{ field: 'whatsapp', op: 'has_number' }] };
    const segment = await createSegment(agent.context, { name: `Limited ${id}`, filter }), other = await createSegment(agent.context, { name: `Plain ${id}`, filter: plain });
    const card = async (ctx: TenantContext) => (await segmentCards(ctx)).find((c) => c.id === segment.id);
    const open = async (ctx: TenantContext) => {
      expect(await previewAudience(ctx, { filter })).toEqual({ total: 1, sendable: 1 });
      expect(await previewAudience(ctx, { segmentId: segment.id })).toEqual({ total: 1, sendable: 1 });
      expect((await segmentContacts(ctx, segment.id, { offset: 0, limit: 10 })).contacts.map((c) => c.id)).toEqual([waiting.contact]);
      expect(await card(ctx)).toMatchObject({ total: 1, sample: [{ id: waiting.contact }] });
    };
    const closed = async (ctx: TenantContext) => {
      for (const attempt of [() => previewAudience(ctx, { filter }), () => previewAudience(ctx, { segmentId: segment.id }), () => previewAudience(ctx, { filter: { match: 'any', conditions: [...plain.conditions, ...filter.conditions] } }),
        () => segmentContacts(ctx, segment.id, { offset: 0, limit: 10 }), () => exportContactsCsv(ctx, { segmentId: segment.id }),
        () => createSegment(ctx, { name: `New ${id}`, filter }), () => updateSegment(ctx, other.id, { filter })])
        await expect(attempt()).rejects.toThrow('every chat');
      expect(await card(ctx)).toMatchObject({ total: null, sendable: null, sample: [], unavailable: true, all_chats_only: true });
      expect((await previewAudience(ctx, { filter: plain })).total).toBeGreaterThan(0);
    };
    const [{ id: templateId }] = await q<{ id: string }>("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'limited_form','en','Marketing','APPROVED','Hi') RETURNING id", [a.accountId, a.context.userId]);
    await open(agent.context);
    try {
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
      await closed(agent.context);
      await open(a.users.admin.context);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned'`, [a.accountId]);
      await closed(agent.context);
      // They may send from the number, but not to these people.
      await expect(createCampaign(agent.context, { name: 'X', templateId, audience: { type: 'segment', segmentId: segment.id }, variables: {} })).rejects.toThrow('every chat');
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
      await setCustomRole(agent, { base: 'admin', access: { contacts: 'admin', campaigns: 'admin', chats: 'none' } });
      await closed({ ...agent.context, role: 'admin' });
    } finally {
      await setCustomRole(agent, null);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
    }
    await open(agent.context);
  });

  it('refuses that member a scheduled flow and an email campaign to such a segment too, with a reason; other segments and members are not refused', async () => {
    const id = await form(a), agent = a.users.agent;
    await send(a, id);
    const segment = await createSegment(a.context, { name: `Waiting ${id}`, filter: { conditions: [{ field: 'form_status', formId: id, op: 'not_completed', waitHours: 24 }] } });
    const plain = await createSegment(a.context, { name: `Everyone ${id}`, filter: { conditions: [{ field: 'whatsapp', op: 'has_number' }] } });
    const theirs = await createSegment(b.context, { name: 'Theirs', filter: { conditions: [{ field: 'whatsapp', op: 'has_number' }] } });
    const publish = async (ctx: TenantContext, segmentId: string) => {
      const [flow] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,'Morning','schedule',$3,'start','whatsapp') RETURNING id`,
        [a.accountId, a.context.userId, JSON.stringify({ schedule: '0 9 * * *', timezone: 'UTC', audience: { type: 'segment', segmentId } })]);
      for (const [key, type, config] of [['start', 'start', { next_node_key: 'hello' }], ['hello', 'send_template', { template_name: 'morning', language: 'en', next_node_key: 'end' }], ['end', 'end', {}]] as const)
        await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, flow.id, key, type, JSON.stringify(config)]);
      const result = await withTenant(ctx, (tx) => publishFlow(tx, { accountId: a.accountId, flowId: flow.id, userId: ctx.userId!, role: ctx.role, caps: ALL_CAPABILITIES }))
        .then(() => 'published', (error) => (error.detail?.issues as { severity: string; field: string; message: string }[]).filter((i) => i.severity === 'error').map((i) => [i.field, i.message]));
      const [{ status }] = await q<{ status: string }>('SELECT status FROM flows WHERE id=$1', [flow.id]);
      expect(status).toBe(result === 'published' ? 'active' : 'draft');
      return result;
    };
    const REASON = 'Only members who can see every chat can see this segment.';
    expect(await publish(agent.context, segment.id)).toBe('published');
    try {
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
      expect(await publish(agent.context, segment.id)).toEqual([['trigger_config.audience', REASON]]);
      expect(await publish(agent.context, plain.id)).toBe('published');
      expect(await publish(agent.context, theirs.id)).toEqual([['trigger_config.audience', 'The chosen segment is not available in this workspace.']]);
      expect(await publish(a.users.admin.context, segment.id)).toBe('published');
      await setCustomRole(agent, { base: 'admin', access: { contacts: 'admin', campaigns: 'admin', shop: 'admin', chats: 'none' } });
      const limited = { ...agent.context, userId: agent.userId, role: 'admin' as const };
      for (const attempt of [() => previewCampaignAudience(limited, segment.id), () => recordEmailConsent(limited, segment.id)]) {
        const response = storeErrorResponse(await attempt().then(() => null, (error: unknown) => error));
        expect([response.status, await response.json()]).toEqual([400, { error: REASON, code: 'all_chats_only' }]);
      }
      expect((await previewCampaignAudience(limited, plain.id)).audience).toBeGreaterThan(0);
    } finally {
      await setCustomRole(agent, null);
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a.accountId]);
    }
    expect((await previewCampaignAudience(agent.context, segment.id)).audience).toBe(1);
  });

  it("knows a campaign's failed form from the campaign's person when the chat message is gone", async () => {
    const id = await form(a);
    const lost = await send(a, id, { status: null, ownChat: false }), arrived = await send(a, id, { status: null, ownChat: false });
    const [{ id: campaign }] = await q<{ id: string }>("INSERT INTO broadcasts(account_id,user_id,name,template_name,status) VALUES($1,$2,'C','t','sent') RETURNING id", [a.accountId, a.context.userId]);
    for (const [who, status] of [[lost, 'failed'], [arrived, 'replied']] as const)
      await q('INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,whatsapp_message_id) SELECT $1,$2,$3,$4,whatsapp_message_id FROM whatsapp_form_sessions WHERE contact_id=$3 AND form_id=$5',
        [a.accountId, campaign, who.contact, status, id]);
    expect(await report(a.context, id)).toMatchObject({ sent: 1, delivered: 1, read: 1, failed: 1, statusUnknown: 0 });
    expect(await members(a, { formId: id, op: 'not_completed', waitHours: 24 }, [lost.contact, arrived.contact])).toEqual([arrived.contact]);
  });

  it('leaves a person out while Meta holds the campaign message with the form', async () => {
    const id = await form(a);
    const held = await send(a, id, { status: null, ownChat: false });
    const [{ id: campaign }] = await q<{ id: string }>("INSERT INTO broadcasts(account_id,user_id,name,template_name,status) VALUES($1,$2,'C','t','sent') RETURNING id", [a.accountId, a.context.userId]);
    await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,whatsapp_message_id,held_at) SELECT $1,$2,$3,'sent',whatsapp_message_id,now() FROM whatsapp_form_sessions WHERE contact_id=$3 AND form_id=$4",
      [a.accountId, campaign, held.contact, id]);
    const notCompleted = { formId: id, op: 'not_completed', waitHours: 24 };
    expect(await members(a, notCompleted, [held.contact])).toEqual([]);
    // Every status report of Meta clears held_at (ingest.ts): the person is back by themselves.
    await q("UPDATE broadcast_recipients SET held_at=NULL,status='delivered' WHERE account_id=$1 AND broadcast_id=$2", [a.accountId, campaign]);
    expect(await members(a, notCompleted, [held.contact])).toEqual([held.contact]);
  });

  it('refuses a form of another workspace, a system form, a missing waiting time and the switch off', async () => {
    const id = await form(a);
    const check = (t: TenantFixture, formId: string) => withTenant(t.users.agent.context, (tx) =>
      assertFilterReferences(tx, t.accountId, parseAudienceFilter({ conditions: [{ field: 'form_status', formId, op: 'completed' }] })));
    await check(a, id);
    await expect(check(b, id)).rejects.toThrow('unavailable in this workspace');
    await expect(check(a, await form(a, { kind: 'date_picker' }))).rejects.toThrow('unavailable in this workspace');
    vi.stubEnv('FORM_REPORTS_ENABLED', '');
    await expect(check(a, id)).rejects.toThrow('switched off');
    for (const bad of [{ op: 'not_completed' }, { op: 'completed', waitHours: 24 }, { op: 'not_completed', waitHours: 1 }, { op: 'not_completed', waitHours: 1000 }])
      expect(() => parseAudienceFilter({ conditions: [{ field: 'form_status', formId: id, ...bad }] })).toThrow();
  });
});
