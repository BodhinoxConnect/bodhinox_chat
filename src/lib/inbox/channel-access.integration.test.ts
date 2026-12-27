// Per-channel team access on PostgreSQL: an agent limited to one WhatsApp number
// cannot list, count, search, open, read, schedule into, note on, be assigned or be
// notified about a conversation of another number or Instagram account, nor see it on
// a contact's profile; an unlimited agent and an admin see everything; another
// workspace's ids are dropped from a list; round robin skips a member without access;
// a member whose last channel is removed has no channels. Runs against the disposable
// test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import type { QuerySpec } from '@/lib/data/types';
import { executeQuery } from '@/lib/repositories/crm';
import { contactOverview } from '@/lib/contacts/profile';
import { readContactAssessments } from '@/lib/ai/assess/repo';
import { pauseConversationForStaff } from '@/lib/ai/handoff';
import { databaseAdmin } from '@/lib/automations/admin-client';
import { createQuote } from '@/lib/commerce/quotes';
import { sendStaffStorefrontLink } from '@/lib/commerce/storefront';
import { allowsNumber, channelAccessFor, ChannelAccessError, listMemberChannels, setMemberChannels } from './channel-access';
import { assignConversations } from './conversation-actions';
import { countInboxConversations, listInboxConversations, matchInboxConversations } from './conversation-list';
import { parseListQuery } from './inbox-filters';
import { applyInboundLifecycle } from './lifecycle';
import { listConversationNotes } from './notes';
import { createNotification } from './notify';
import { createRoutingRule, deleteRoutingRule } from './routing';
import { createScheduledReply, listScheduledReplies, updateScheduledReply } from './scheduled-replies';
import { parseInboxSearchParams, searchInboxMessages } from './search';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), limitedA = randomUUID(), freeA = randomUUID(), emptiedA = randomUUID(), ownerB = randomUUID();
const users = [adminA, limitedA, freeA, emptiedA, ownerB];
const wa1 = randomUUID(), wa2 = randomUUID(), wa3 = randomUUID(), waB = randomUUID();
const asAdmin: TenantContext & { userId: string } = { accountId: accountA, userId: adminA, role: 'admin' };
const asLimited: TenantContext = { accountId: accountA, userId: limitedA, role: 'agent' };
const asFree: TenantContext = { accountId: accountA, userId: freeA, role: 'agent' };
const asEmptied: TenantContext = { accountId: accountA, userId: emptiedA, role: 'agent' };
const seed = String(Date.now()).slice(-8);
const word = `zq${seed}chan`;
let owner: pg.Client;
let ig1 = '';
let contact = '';
let phone = 0;
const c: Record<'wa1' | 'wa2' | 'ig' | 'legacy', string> = { wa1: '', wa2: '', ig: '', legacy: '' };

async function newContact(): Promise<string> {
  return (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [accountA, adminA, `9198${seed}${String(phone++).padStart(2, '0')}`, `Chan ${phone}`])).rows[0].id as string;
}

/** A conversation on a channel with one customer message carrying the search word. */
async function conversation(contactId: string, channel: { wa?: string | null; ig?: string }, assignee: string | null = null) {
  const id = (await owner.query(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,
      assigned_agent_id,last_message_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()) RETURNING id`,
    [accountA, adminA, contactId, channel.ig ? 'instagram' : 'whatsapp', channel.wa ?? null, channel.ig ?? null, assignee])).rows[0].id as string;
  const message = (await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
    VALUES($1,$2,'customer','text',$3) RETURNING id`, [accountA, id, `${word} hello`])).rows[0].id as string;
  return { id, message };
}

const list = async (ctx: TenantContext) =>
  (await listInboxConversations(ctx, parseListQuery(new URLSearchParams()))).conversations.map((row) => row.id).sort();
const open = async (ctx: TenantContext, id: string) => (await executeQuery({
  resource: 'conversations', operation: 'select', projection: 'id', filters: [{ field: 'id', op: 'eq', value: id }],
  cardinality: 'maybeSingle',
} as QuerySpec, ctx, true)).data;
const messagesOf = async (ctx: TenantContext, conversationId: string) => (await executeQuery({
  resource: 'messages', operation: 'select', projection: 'id', filters: [{ field: 'conversation_id', op: 'eq', value: conversationId }],
} as QuerySpec, ctx, true)).data as { id: string }[];
const search = (ctx: TenantContext) => withTenant(ctx, (tx) => searchInboxMessages(tx,
  { accountId: ctx.accountId, userId: ctx.userId!, role: ctx.role! }, parseInboxSearchParams(new URLSearchParams({ q: word }), ctx.userId!)));
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error as { code?: string }).code ?? 'other');

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('per-channel team access on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Channel test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Channels A',$2),($3,'Channels B',$4)", [accountA, adminA, accountB, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'agent'),($6,$7,'owner')`,
      [accountA, adminA, limitedA, freeA, emptiedA, accountB, ownerB]);
    await owner.query(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,display_name,is_default) VALUES
      ($1,$5,$6,$7,'enc','connected','Brand one',true),($2,$5,$6,$8,'enc','connected','Brand two',false),
      ($3,$5,$6,$9,'enc','connected','Spare',false),($4,$10,$11,$12,'enc','connected','B line',true)`,
      [wa1, wa2, wa3, waB, accountA, adminA, `pn-${seed}-1`, `pn-${seed}-2`, `pn-${seed}-3`, accountB, ownerB, `pn-${seed}-b`]);
    ig1 = (await owner.query(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id,status)
      VALUES($1,$2,$3,'enc',$4,'active') RETURNING id`, [accountA, `7${seed}1`, `brand_${seed}`, adminA])).rows[0].id;
    contact = await newContact();
    c.wa1 = (await conversation(contact, { wa: wa1 })).id;
    c.wa2 = (await conversation(contact, { wa: wa2 })).id;
    c.ig = (await conversation(contact, { ig: ig1 })).id;
    c.legacy = (await conversation(await newContact(), { wa: wa1 })).id;
    // A legacy row from before numbers: no channel id at all.
    await owner.query('UPDATE conversations SET whatsapp_config_id=NULL WHERE id=$1', [c.legacy]);
    // limitedA: WhatsApp number one only (another workspace's number is dropped). emptiedA: the spare number only.
    expect(await setMemberChannels(asAdmin, limitedA, { mode: 'selected', whatsapp: [wa1, waB], instagram: [] }))
      .toEqual({ whatsapp: [wa1], instagram: [] });
    await setMemberChannels(asAdmin, emptiedA, { mode: 'selected', whatsapp: [wa3], instagram: [] });
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('lists, counts and searches only the limited member\'s channel; unlimited members and admins see all', async () => {
    const all = Object.values(c).sort();
    expect(await list(asLimited)).toEqual([c.wa1]);
    expect(await list(asFree)).toEqual(all);
    expect(await list(asAdmin)).toEqual(all);
    const counts = await countInboxConversations(asLimited, parseListQuery(new URLSearchParams()));
    expect(counts.views.all).toBe(1);
    expect(counts.channels).toEqual({ all: 1, whatsapp: 1, instagram: 0 });
    expect((await countInboxConversations(asFree, parseListQuery(new URLSearchParams()))).views.all).toBe(4);
    expect((await search(asLimited)).results.map((r) => r.conversation_id)).toEqual([c.wa1]);
    expect((await search(asFree)).results).toHaveLength(4);
    // A realtime resync names a hidden conversation: it is dropped, never returned.
    const changes = await matchInboxConversations(asLimited, parseListQuery(new URLSearchParams()), { ids: [c.wa2, c.ig, c.wa1] });
    expect(changes.conversations.map((row) => row.id)).toEqual([c.wa1]);
    expect(changes.removedIds.sort()).toEqual([c.wa2, c.ig].sort());
  });

  it('opens a thread and its messages by id only on an allowed channel (others are not found)', async () => {
    for (const hidden of [c.wa2, c.ig, c.legacy]) {
      expect(await open(asLimited, hidden)).toBeNull();
      expect(await messagesOf(asLimited, hidden)).toEqual([]);
      expect(await code(withTenant(asLimited, (tx) => listConversationNotes(tx, accountA, hidden)))).toBe('not_found');
    }
    expect(await open(asLimited, c.wa1)).toMatchObject({ id: c.wa1 });
    expect(await messagesOf(asLimited, c.wa1)).toHaveLength(1);
    expect(await open(asFree, c.ig)).toMatchObject({ id: c.ig });
    expect(await open(asAdmin, c.legacy)).toMatchObject({ id: c.legacy });
  });

  it('refuses sending from another number and scheduling a reply into another channel', async () => {
    const limited = await channelAccessFor(asLimited);
    expect(allowsNumber(limited, wa1)).toBe(true);
    expect(allowsNumber(limited, wa2)).toBe(false);
    expect(allowsNumber(await channelAccessFor(asFree), wa2)).toBe(true);
    const soon = new Date(Date.now() + 60 * 60_000);
    expect(await code(createScheduledReply(asLimited, { conversationId: c.wa2, content: 'Later', sendAt: soon }))).toBe('notFound');
    expect(await code(createScheduledReply(asLimited, { conversationId: c.wa1, content: 'Later', sendAt: soon }))).not.toBe('notFound');
  });

  it('never assigns a conversation to a member without access to its channel', async () => {
    const assign = (ids: string[], to: string) => withTenant(asAdmin, (tx) => assignConversations(tx, accountA, ids, to));
    expect(await assign([c.wa2, c.ig], limitedA)).toEqual([]);
    expect(await assign([c.wa1], limitedA)).toEqual([c.wa1]);
    // Every other writer meets the database trigger.
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${limitedA}::uuid
      WHERE account_id=${accountA}::uuid AND id=${c.wa2}::uuid`)).rejects.toThrow();
    expect((await owner.query('SELECT assigned_agent_id FROM conversations WHERE id=$1', [c.wa2])).rows[0].assigned_agent_id).toBeNull();
    expect(await assign([c.wa2], freeA)).toEqual([c.wa2]);
    await owner.query('UPDATE conversations SET assigned_agent_id=NULL WHERE id = ANY($1::uuid[])', [[c.wa1, c.wa2]]);
  });

  it('shows a contact\'s conversations on allowed channels only', async () => {
    const limited = await contactOverview(asLimited, contact);
    expect(limited?.conversations.map((v) => v.id)).toEqual([c.wa1]);
    expect((await contactOverview(asFree, contact))?.conversations.map((v) => v.id).sort()).toEqual([c.wa1, c.wa2, c.ig].sort());
  });

  it('notifies only members who may see the conversation', async () => {
    const result = await withTenant(asAdmin, (tx) => createNotification(tx, {
      accountId: accountA, userIds: [limitedA, freeA], event: 'mention', title: 'Mentioned', conversationId: c.wa2,
      dedupeKey: `channel-test:${seed}`,
    }));
    expect(result.inApp).toEqual([freeA]);
  });

  it('refuses a storefront link or quote from a conversation the member cannot see', async () => {
    const link = (ctx: TenantContext, conversationId: string) => code(sendStaffStorefrontLink({ ...ctx, userId: ctx.userId! },
      { conversationId, purpose: 'shop', ttlHours: 24, message: null, clientRequestId: randomUUID() }));
    expect(await link(asLimited, c.wa2)).toBe('contact_not_found');
    expect(await link(asFree, c.wa2)).not.toBe('contact_not_found');
    // A contact whose only chat is on number two: the limited member has no conversation to send the quote into.
    const other = await newContact();
    await conversation(other, { wa: wa2 });
    const quote = (ctx: TenantContext) => code(createQuote({ ...ctx, userId: ctx.userId! },
      { contactId: other, lines: [], note: null, expiresInHours: 24, clientRequestId: randomUUID() }));
    expect(await quote(asLimited)).toBe('number_unavailable');
    expect(await quote(asFree)).not.toBe('number_unavailable');
  });

  it('hides scheduled replies of a hidden conversation from listing, editing and cancelling', async () => {
    const reply = await createScheduledReply(asAdmin, { conversationId: c.wa2, content: 'Later', sendAt: new Date(Date.now() + 3_600_000) });
    expect(await listScheduledReplies(asLimited, c.wa2)).toEqual([]);
    expect((await listScheduledReplies(asFree, c.wa2)).map((r) => r.id)).toEqual([reply.id]);
    expect(await code(updateScheduledReply(asLimited, reply.id, { kind: 'cancel' }))).toBe('notFound');
    expect(await code(updateScheduledReply(asLimited, reply.id, { kind: 'edit', content: 'Changed' }))).toBe('notFound');
    expect((await updateScheduledReply(asAdmin, reply.id, { kind: 'cancel' })).status).toBe('cancelled');
  });

  it('returns a contact\'s assessment only from a visible conversation', async () => {
    const other = await newContact();
    const hidden = await conversation(other, { wa: wa2 });
    await owner.query(`INSERT INTO ai_assessments(account_id,contact_id,conversation_id,intent,intent_confidence,qualification,rationale,
      source_message_ids,source,prompt_version) VALUES($1,$2,$3,'pricing',80,'{}','Asked about price',ARRAY[$4]::uuid[],'deterministic','t1')`,
    [accountA, other, hidden.id, hidden.message]);
    expect(await withTenant(asLimited, (tx) => readContactAssessments(tx, accountA, [other]))).toEqual([]);
    expect(await withTenant(asFree, (tx) => readContactAssessments(tx, accountA, [other]))).toHaveLength(1);
  });

  it('a browser upsert cannot update or return a hidden conversation, nor attach a reaction to one', async () => {
    const upsert = (ctx: TenantContext, id: string) => executeQuery({ resource: 'conversations', operation: 'upsert', projection: 'id', returning: true,
      values: { id, contact_id: contact, last_message_text: `upsert ${ctx.userId}` } } as unknown as QuerySpec, ctx, true);
    expect(await upsert(asLimited, c.wa2)).toMatchObject({ data: [], error: null });
    expect((await owner.query('SELECT last_message_text FROM conversations WHERE id=$1', [c.wa2])).rows[0].last_message_text).toBeNull();
    expect(await upsert(asFree, c.wa2)).toMatchObject({ data: [{ id: c.wa2 }], error: null });
    const message = (await owner.query('SELECT id FROM messages WHERE conversation_id=$1 LIMIT 1', [c.wa2])).rows[0].id;
    const react = async (ctx: TenantContext) => (await executeQuery({ resource: 'message_reactions', operation: 'insert',
      values: { message_id: message, conversation_id: c.wa2, actor_type: 'agent', actor_id: ctx.userId, emoji: '👍' } } as unknown as QuerySpec,
    ctx, true)).error?.code;
    expect(await react(asLimited)).toBe('RELATED_RECORD_FORBIDDEN');
    expect(await react(asFree)).not.toBe('RELATED_RECORD_FORBIDDEN');
  });

  it('flow run variables and events of a hidden conversation are not readable', async () => {
    const flow = (await owner.query("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'Chan','manual') RETURNING id",
      [accountA, adminA])).rows[0].id;
    const run = (await owner.query(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars)
      VALUES($1,$2,$3,$4,$5,'completed','end','{"order":"secret"}') RETURNING id`, [accountA, flow, adminA, contact, c.wa2])).rows[0].id;
    await owner.query("INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key) VALUES($1,$2,'started','start')", [accountA, run]);
    const read = async (ctx: TenantContext, resource: string, field: string) => ((await executeQuery({ resource, operation: 'select',
      projection: 'id', filters: [{ field, op: 'eq', value: run }] } as QuerySpec, ctx, true)).data as unknown[]).length;
    expect(await read(asLimited, 'flow_runs', 'id')).toBe(0);
    expect(await read(asLimited, 'flow_run_events', 'flow_run_id')).toBe(0);
    expect(await read(asFree, 'flow_runs', 'id')).toBe(1);
    expect(await read(asFree, 'flow_run_events', 'flow_run_id')).toBe(1);
  });

  it('an AI handoff to a member without access still pauses the bot and leaves the chat unassigned', async () => {
    const db = databaseAdmin({ accountId: accountA, userId: adminA, role: 'owner' });
    const handoff = (conversationId: string) => pauseConversationForStaff(db, { accountId: accountA, conversationId, contactId: contact,
      summary: 'Needs a person', handoffAgentId: limitedA });
    await handoff(c.wa2);
    expect((await owner.query('SELECT bot_paused, ai_autoreply_disabled, assigned_agent_id FROM conversations WHERE id=$1', [c.wa2])).rows[0])
      .toEqual({ bot_paused: true, ai_autoreply_disabled: true, assigned_agent_id: null });
    await handoff(c.wa1);
    expect((await owner.query('SELECT bot_paused, assigned_agent_id FROM conversations WHERE id=$1', [c.wa1])).rows[0])
      .toEqual({ bot_paused: true, assigned_agent_id: limitedA });
    await owner.query(`UPDATE conversations SET bot_paused=false, ai_autoreply_disabled=false, ai_handoff_summary=NULL, ai_handoff_at=NULL,
      assigned_agent_id=NULL WHERE id = ANY($1::uuid[])`, [[c.wa1, c.wa2]]);
  });

  it('round robin skips a member without access to the conversation channel', async () => {
    const rule = await createRoutingRule(asAdmin, { name: 'Brands', enabled: true, reassign_after_minutes: null, conditions: {},
      assign_to: { mode: 'round_robin', user_ids: [limitedA, freeA] } });
    try {
      for (let i = 0; i < 2; i++) {
        const routed = await conversation(await newContact(), { wa: wa2 });
        expect((await applyInboundLifecycle({ accountId: accountA, conversationId: routed.id, contactId: contact, messageId: routed.message,
          text: 'hi' })).routedTo).toBe(freeA);
      }
      const own = await conversation(await newContact(), { wa: wa1 });
      expect((await applyInboundLifecycle({ accountId: accountA, conversationId: own.id, contactId: contact, messageId: own.message,
        text: 'hi' })).routedTo).not.toBeNull();
    } finally {
      await deleteRoutingRule(asAdmin, rule.id);
    }
  });

  it('only admins set lists, owners and admins cannot be limited, and another workspace\'s member is not found', async () => {
    expect(await code(setMemberChannels({ ...asFree, userId: freeA }, limitedA, { mode: 'all' }))).toBe('forbidden');
    expect(await code(setMemberChannels(asAdmin, adminA, { mode: 'selected', whatsapp: [wa1], instagram: [] }))).toBe('not_restrictable');
    expect(await code(setMemberChannels(asAdmin, ownerB, { mode: 'all' }))).toBe('not_found');
    await expect(setMemberChannels(asAdmin, ownerB, { mode: 'all' })).rejects.toBeInstanceOf(ChannelAccessError);
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='members.channels_updated'",
      [accountA])).rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it('a member whose last channel is removed has no channels, not every channel', async () => {
    expect(await list(asEmptied)).toEqual([]);
    await owner.query('DELETE FROM whatsapp_config WHERE id=$1', [wa3]);
    const lists = await withTenant(asAdmin, (tx) => listMemberChannels(tx, accountA));
    expect(lists.get(emptiedA)).toEqual({ whatsapp: [], instagram: [] });
    expect(await channelAccessFor(asEmptied)).toEqual({ restricted: true, whatsapp: new Set(), instagram: new Set(), messenger: new Set(), webchat: false });
    expect(await list(asEmptied)).toEqual([]);
    // Back to every channel.
    await setMemberChannels(asAdmin, emptiedA, { mode: 'all' });
    // Every conversation of the workspace, including the ones later tests added.
    expect(await list(asEmptied)).toEqual(await list(asAdmin));
  });
});
