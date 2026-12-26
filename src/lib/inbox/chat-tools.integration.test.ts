// A01 on PostgreSQL: stars, "unread for me" and mute are per member and workspace, follow what the member may see, go with
// the message, chat, contact and membership, survive a contact merge, and a mute holds back only new-message alerts.
// Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { notifyAssignedMessage, notifyInboundAlertsTx } from '@/lib/notifications/emit';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { executeRpc } from '@/lib/repositories/rpc';
import { encrypt } from '@/lib/whatsapp/encryption';
import { bulkConversationAction } from './bulk-actions';
import { setConversationUnread } from './conversation-actions';
import { listInboxConversations, matchInboxConversations } from './conversation-list';
import { parseListQuery } from './inbox-filters';
import { LabelError } from './labels';
import { listMuted, setMemberState } from './member-state';
import { createNotification, NOTIFICATION_EVENTS } from './notify';
import { decodeSearchCursor } from './search';
import { listStars, setStar } from './stars';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const admin = randomUUID(), agent = randomUUID(), agent2 = randomUUID(), viewer = randomUUID(), ownerB = randomUUID();
const users = [admin, agent, agent2, viewer, ownerB];
type Member = TenantContext & { userId: string };
const asAdmin: Member = { accountId: A, userId: admin, role: 'admin' };
const asAgent: Member = { accountId: A, userId: agent, role: 'agent' };
const asAgent2: Member = { accountId: A, userId: agent2, role: 'agent' };
const asViewer: Member = { accountId: A, userId: viewer, role: 'viewer' };
const asB: Member = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
const ALL = parseListQuery(new URLSearchParams('scope=all'));
let owner: pg.Client;
let phone = 0;

const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const id = async (sql: string, params: unknown[]) => (await q(sql, params))[0].id as string;
const code = (work: Promise<unknown>) => work.then(() => null, (error) => (error instanceof LabelError ? error.code : String(error)));
const page = { limit: 50 };
const starred = async (ctx: TenantContext) => (await listStars(ctx, page)).messages.map((m) => m.message_id);
const worker = <T>(op: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: A, role: 'owner' }, op, getWorkerPrisma());

async function chat(account = A, assignee: string | null = null) {
  const by = account === A ? admin : ownerB;
  const contact = await id('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
    [account, by, `9199${seed}${String(phone++).padStart(2, '0')}`]);
  const conversation = await id('INSERT INTO conversations(account_id,user_id,contact_id,assigned_agent_id,last_message_at) VALUES($1,$2,$3,$4,now()) RETURNING id',
    [account, by, contact, assignee]);
  return { contact, conversation };
}
const message = (conversation: string, text = 'hello', account = A) =>
  id("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text',$3) RETURNING id", [account, conversation, text]);
/** The member's own list row of a chat. */
const row = async (ctx: TenantContext, conversation: string) => (await matchInboxConversations(ctx, ALL, { ids: [conversation] })).conversations[0];
const flags = async (ctx: TenantContext, conversation: string) => {
  const { muted, unread_for_me } = await row(ctx, conversation);
  return { muted, unread_for_me };
};
const setVisibility = (value: 'all' | 'assigned_or_team') => q(
  `INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
   ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [A, value]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('everyday chat tools on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Chat tools test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Tools A',$2),($3,'Tools B',$4)", [A, admin, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES
      ($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`, [A, admin, agent, agent2, viewer, B, ownerB]);
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', 'true'); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM message_stars WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM conversation_member_state WHERE account_id=ANY($1::uuid[])', [[A, B]]);
  });

  it('stars per member, for every role, idempotently; another member and another workspace see and change nothing', async () => {
    const mine = await message((await chat()).conversation), theirs = await message((await chat(B)).conversation, 'b', B);
    await setStar(asViewer, mine, true);
    const before = (await listStars(asViewer, page)).messages;
    expect(before).toMatchObject([{ message_id: mine, text: 'hello', sender_type: 'customer', content_type: 'text', deleted: false, channel: 'whatsapp' }]);
    await setStar(asViewer, mine, true);
    expect((await listStars(asViewer, page)).messages).toEqual(before);
    expect(await starred(asAdmin)).toEqual([]);
    await setStar(asAdmin, mine, false);
    expect(await starred(asViewer)).toEqual([mine]);
    for (const on of [true, false]) {
      expect(await code(setStar(asB, mine, on))).toBe('not_found');
      expect(await code(setStar(asAgent, theirs, on))).toBe('not_found');
    }
    expect(await code(setStar(asAgent, 'not-a-uuid', true))).toBe('not_found');
    expect(await starred(asB)).toEqual([]);
    await setStar(asViewer, mine, false);
    await setStar(asViewer, mine, false);
    expect(await starred(asViewer)).toEqual([]);
  });

  it('keeps both tables to the member even without the explicit filters, and the worker only reads and clears mutes', async () => {
    const c = await chat();
    await setStar(asAgent, await message(c.conversation), true);
    await setMemberState(asAgent, c.conversation, 'muted_at', true);
    const seen = (ctx: TenantContext) => withTenant(ctx, async (tx) => [
      ...await tx.$queryRaw<unknown[]>`SELECT 1 FROM message_stars`, ...await tx.$queryRaw<unknown[]>`SELECT 1 FROM conversation_member_state`].length);
    expect(await seen(asAgent)).toBe(2);
    for (const ctx of [asAgent2, asAdmin, asB]) expect(await seen(ctx)).toBe(0);
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO conversation_member_state(account_id,user_id,conversation_id,muted_at)
      VALUES(${A}::uuid,${agent2}::uuid,${c.conversation}::uuid,now())`)).rejects.toThrow(/row-level security/);
    expect(await worker((tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM conversation_member_state`)).toHaveLength(1);
    // A deleted chat that stays as a new one loses them (chat-delete-job.ts).
    expect(await worker((tx) => tx.$executeRaw`UPDATE conversation_member_state SET muted_at=NULL`)).toBe(1);
    await expect(worker((tx) => tx.$executeRaw`UPDATE conversation_member_state SET user_id=${agent2}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(worker((tx) => tx.$executeRaw`DELETE FROM conversation_member_state`)).rejects.toThrow(/permission denied/);
    await expect(worker((tx) => tx.$queryRaw`SELECT 1 FROM message_stars`)).rejects.toThrow(/permission denied/);
  });

  it('pages the starred list newest first without gaps, and narrows it to one chat', async () => {
    const one = await chat(), two = await chat();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await message(i % 2 ? two.conversation : one.conversation, `m${i}`));
    for (const m of ids) await setStar(asAgent, m, true);
    // Two stars at the same instant: the id breaks the tie.
    await q("UPDATE message_stars SET starred_at='2027-01-01T00:00:00Z' WHERE message_id=ANY($1::uuid[])", [ids.slice(0, 2)]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const result: Awaited<ReturnType<typeof listStars>> = await listStars(asAgent, { limit: 1, cursor: cursor ? decodeSearchCursor(cursor)! : undefined });
      seen.push(...result.messages.map((m) => m.message_id));
      cursor = result.next_cursor;
    } while (cursor);
    expect(seen).toEqual(await starred(asAgent));
    expect([...seen].sort()).toEqual([...ids].sort());
    expect((await listStars(asAgent, { ...page, conversationId: two.conversation })).messages.map((m) => m.message_id).sort()).toEqual([ids[1], ids[3]].sort());
    expect(await code(listStars(asB, { ...page, conversationId: two.conversation }))).toBe('not_found');
  });

  it('leaves out hidden and erased messages and chats the member may not see; masks numbers', async () => {
    vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
    const c = await chat(A, agent2);
    const hidden = await message(c.conversation), erased = await message(c.conversation), kept = await message(c.conversation, 'call +91 98765 43210');
    for (const m of [hidden, erased, kept]) await setStar(asAgent, m, true);
    await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE id=$1', [hidden, admin]);
    await q('UPDATE messages SET deleted_by_customer_at=now(), content_text=NULL WHERE id=$1', [erased]);
    await q('UPDATE messages SET deleted_by_customer_at=now() WHERE id=$1', [kept]);
    expect((await listStars(asAgent, page)).messages).toMatchObject([{ message_id: kept, deleted: true }]);
    for (const m of [hidden, erased]) for (const ctx of [asAgent, asAdmin]) expect(await code(setStar(ctx, m, true))).toBe('not_found');
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [A, agent]);
    await setVisibility('assigned_or_team');
    try {
      expect(await starred(asAgent)).toEqual([]);
      expect(await code(setStar(asAgent, kept, true))).toBe('not_found');
      expect(await code(setMemberState(asAgent, c.conversation, 'muted_at', true))).toBe('not_found');
      await setVisibility('all');
      const [masked] = (await listStars(asAgent, page)).messages;
      expect(masked.text).not.toContain('98765');
      expect(masked.contact_name).not.toContain(seed);
    } finally {
      await setVisibility('all');
      await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [A, agent]);
    }
  });

  it('returns muted and unread_for_me per member in the chat list, only while the switch is on', async () => {
    const c = await chat();
    await setMemberState(asViewer, c.conversation, 'unread_marked_at', true);
    await setMemberState(asViewer, c.conversation, 'muted_at', true);
    expect(await flags(asViewer, c.conversation)).toEqual({ muted: true, unread_for_me: true });
    expect(await flags(asAdmin, c.conversation)).toEqual({ muted: false, unread_for_me: false });
    expect((await listInboxConversations(asViewer, ALL)).conversations.find((r) => r.id === c.conversation)).toMatchObject({ muted: true, unread_for_me: true });
    expect(await listMuted(asViewer)).toEqual([c.conversation]);
    expect(await listMuted(asAdmin)).toEqual([]);
    // The team's count is untouched.
    expect(await q('SELECT unread_count FROM conversations WHERE id=$1', [c.conversation])).toEqual([{ unread_count: 0 }]);
    await setMemberState(asViewer, c.conversation, 'unread_marked_at', false);
    expect(await flags(asViewer, c.conversation)).toEqual({ muted: true, unread_for_me: false });
    vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', '');
    expect(await row(asViewer, c.conversation)).not.toHaveProperty('muted');
    expect(await row(asViewer, c.conversation)).not.toHaveProperty('unread_for_me');
  });

  it('opening the chat or marking it read clears only that member\'s own mark', async () => {
    const c = await chat();
    const ways: [string, () => Promise<unknown>][] = [
      ['open', () => executeRpc('mark_conversation_read', { p_conversation_id: c.conversation }, asAgent, true)],
      ['mark read', () => withTenant(asAgent, (tx) => setConversationUnread(tx, A, c.conversation, false))],
      ['bulk read', () => bulkConversationAction(asAgent, { action: { type: 'read' }, target: { ids: [c.conversation] } })],
    ];
    await setMemberState(asAgent2, c.conversation, 'unread_marked_at', true);
    for (const [name, open] of ways) {
      await setMemberState(asAgent, c.conversation, 'unread_marked_at', true);
      await withTenant(asAgent, (tx) => setConversationUnread(tx, A, c.conversation, true));
      expect((await flags(asAgent, c.conversation)).unread_for_me, name).toBe(true);
      await open();
      expect((await flags(asAgent, c.conversation)).unread_for_me, name).toBe(false);
    }
    expect((await flags(asAgent2, c.conversation)).unread_for_me).toBe(true);
  });

  it('mutes and unmutes many chats, refusing another workspace\'s', async () => {
    const one = await chat(), two = await chat(), other = await chat(B);
    const bulk = (type: 'mute' | 'unmute') => bulkConversationAction(asAgent, { action: { type }, target: { ids: [one.conversation, two.conversation, other.conversation] } });
    await setMemberState(asAgent, one.conversation, 'muted_at', true);
    expect(await bulk('mute')).toEqual({ matched: 2, changed: 1, refusedIds: [other.conversation] });
    expect((await listMuted(asAgent)).sort()).toEqual([one.conversation, two.conversation].sort());
    expect(await listMuted(asAgent2)).toEqual([]);
    expect(await bulk('unmute')).toMatchObject({ matched: 2, changed: 2 });
    expect(await listMuted(asAgent)).toEqual([]);
    // A mute is the member's own: admins read nothing of it in the audit log.
    expect(await q("SELECT action FROM audit_logs WHERE account_id=$1 AND action LIKE 'inbox.bulk_%mute'", [A])).toEqual([]);
  });

  it('a mute holds back every new-message alert of that member and chat, in app, email and push, and nothing else', async () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    await q(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push)
      SELECT $1, u, e, true, true, true FROM unnest($2::uuid[]) u, unnest($3::text[]) e`, [A, [agent, agent2], [...NOTIFICATION_EVENTS]]);
    const told = async (conversation: string) => {
      const [counts] = await q(`SELECT
        (SELECT array_agg(DISTINCT user_id::text) FROM notifications WHERE conversation_id=$1 AND type=ANY($2::text[])) AS app,
        (SELECT array_agg(DISTINCT user_id::text) FROM notification_email_queue WHERE link LIKE '%' || $1::text AND event=ANY($2::text[])) AS email,
        (SELECT array_agg(DISTINCT user_id::text) FROM notification_push_queue WHERE conversation_id=$1 AND event=ANY($2::text[])) AS push`,
        [conversation, ['assigned_message', 'new_message_any', 'new_lead']]);
      return counts as { app: string[] | null; email: string[] | null; push: string[] | null };
    };
    const NONE = { app: null, email: null, push: null }, ONLY2 = { app: [agent2], email: [agent2], push: [agent2] };
    try {
      const assigned = await chat(A, agent), open = await chat(), lead = await chat();
      for (const c of [assigned, open, lead]) await setMemberState(asAgent, c.conversation, 'muted_at', true);
      const input = (c: { contact: string; conversation: string }, messageId: string) => ({ accountId: A, conversationId: c.conversation, contactId: c.contact, messageId });
      await worker(async (tx) => notifyAssignedMessage(tx, input(assigned, randomUUID())));
      expect(await told(assigned.conversation)).toEqual(NONE);
      for (const [c, isFirstInboundMessage] of [[open, false], [lead, true]] as const) {
        const messageId = await message(c.conversation);
        await worker((tx) => notifyInboundAlertsTx(tx, { ...input(c, messageId), isFirstInboundMessage }));
        expect(await told(c.conversation)).toEqual(ONLY2);
      }
      // Every other event about the muted chat still arrives: mentions, calls, handovers, service levels and the rest.
      const others = NOTIFICATION_EVENTS.filter((event) => !['assigned_message', 'new_message_any', 'new_lead'].includes(event));
      for (const event of others) {
        const result = await worker((tx) => createNotification(tx, { accountId: A, userIds: [agent], event, title: 'Test', conversationId: assigned.conversation, dedupeKey: `t:${event}` }));
        expect(result.inApp, event).toEqual([agent]);
      }
      // An assignment is told by the database trigger, muted or not.
      await withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${agent}::uuid WHERE id=${open.conversation}::uuid`);
      expect(await q("SELECT user_id::text AS u FROM notifications WHERE conversation_id=$1 AND type='conversation_assigned'", [open.conversation])).toEqual([{ u: agent }]);
      // Unmuted, or the switch off: the alert is back.
      await setMemberState(asAgent, assigned.conversation, 'muted_at', false);
      await worker(async (tx) => notifyAssignedMessage(tx, input(assigned, randomUUID())));
      expect((await told(assigned.conversation)).app).toEqual([agent]);
      vi.stubEnv('INBOX_CHAT_TOOLS_ENABLED', '');
      const off = await chat(A, agent);
      await setMemberState(asAgent, off.conversation, 'muted_at', true);
      await worker(async (tx) => notifyAssignedMessage(tx, input(off, randomUUID())));
      expect(await told(off.conversation)).toEqual({ app: [agent], email: [agent], push: [agent] });
    } finally {
      await q('DELETE FROM notification_preferences WHERE account_id=$1', [A]);
    }
  });

  it('follows a contact merge: stars stay on their messages, and a member with a row on both chats keeps both settings', async () => {
    const number = await id(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status)
      VALUES($1,$2,$3,$4,$5,'connected') RETURNING id`, [A, admin, `78${seed}`, `88${seed}`, encrypt('test-only-token')]);
    const person = async (digits: string) => {
      const contact = await id('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id', [A, admin, digits]);
      return { contact, conversation: await id(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id)
        VALUES($1,$2,$3,'whatsapp',$4) RETURNING id`, [A, admin, contact, number]) };
    };
    const kept = await person(`+44 7700 8${seed.slice(-5)}`), merged = await person(`+44 07700 8${seed.slice(-5)}`);
    const star = await message(merged.conversation, 'starred');
    await setStar(asAgent, star, true);
    await setMemberState(asAdmin, kept.conversation, 'unread_marked_at', true);
    await setMemberState(asAdmin, merged.conversation, 'muted_at', true);
    await setMemberState(asAgent, merged.conversation, 'muted_at', true);
    await mergeContacts({ accountId: A, userId: admin, role: 'admin' }, kept.contact, merged.contact);
    expect((await listStars(asAgent, page)).messages).toMatchObject([{ message_id: star, conversation_id: kept.conversation }]);
    expect(await flags(asAdmin, kept.conversation)).toEqual({ muted: true, unread_for_me: true });
    expect(await flags(asAgent, kept.conversation)).toEqual({ muted: true, unread_for_me: false });
    expect(await q('SELECT 1 FROM conversation_member_state WHERE conversation_id=$1', [merged.conversation])).toEqual([]);
  });

  it('goes with the message, the chat, an erased contact and the member who leaves', async () => {
    const left = async () => (await q(`SELECT (SELECT count(*)::int FROM message_stars WHERE account_id=$1) AS stars,
      (SELECT count(*)::int FROM conversation_member_state WHERE account_id=$1) AS states`, [A]))[0];
    const both = async (ctx: Member) => {
      const c = await chat();
      const m = await message(c.conversation);
      await setStar(ctx, m, true);
      await setMemberState(ctx, c.conversation, 'muted_at', true);
      return { ...c, message: m };
    };
    const one = await both(asAgent);
    await q('DELETE FROM messages WHERE id=$1', [one.message]);
    expect(await left()).toEqual({ stars: 0, states: 1 });
    await q('DELETE FROM conversations WHERE id=$1', [one.conversation]);
    expect(await left()).toEqual({ stars: 0, states: 0 });
    await runContactErasure(A, { contactId: (await both(asAgent)).contact, requestedBy: admin });
    expect(await left()).toEqual({ stars: 0, states: 0 });
    await both(asAgent2);
    await both(asAgent);
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A, agent2]);
    try {
      expect(await left()).toEqual({ stars: 1, states: 1 });
    } finally {
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, agent2]);
    }
    expect(await starred(asAgent2)).toEqual([]);
  });
});
