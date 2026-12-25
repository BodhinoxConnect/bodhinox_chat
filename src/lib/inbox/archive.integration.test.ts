// v3.0-a: archived chats (INBOX_ARCHIVE_ENABLED) on a real PostgreSQL with the constrained app role: only resolved ones,
// in the Archived view and no other, back at once on a new message, and never across workspaces.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { bulkConversationAction, MAX_BULK_CONVERSATIONS } from './bulk-actions';
import { archiveConversations, resolveConversations } from './conversation-actions';
import { listInboxConversations, matchInboxConversations } from './conversation-list';
import { labelFilter, listQueryParams, parseListQuery, type InboxFilter } from './inbox-filters';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), otherA = randomUUID(), ownerB = randomUUID();
type Actor = Required<Omit<TenantContext, 'clientIp'>>;
const asOwner: Actor = { accountId: A, userId: ownerA, role: 'owner' };
const asAgent: Actor = { accountId: A, userId: agentA, role: 'agent' };
const asB: Actor = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-7);
let db: pg.Client;
let label = '';
let n = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

async function chat(status: 'open' | 'closed', account = A, user = ownerA, assignee: string | null = null): Promise<{ id: string; contact: string }> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Archive') RETURNING id::text", [account, user, `93${seed}${100 + ++n}`])).rows[0].id;
  const id = (await q("INSERT INTO conversations(account_id,user_id,contact_id,status,unread_count,last_message_at,assigned_agent_id) VALUES($1,$2,$3,'open',2,now(),$4) RETURNING id::text",
    [account, user, contact, assignee])).rows[0].id;
  if (status === 'closed') await q("UPDATE conversations SET status='closed' WHERE id=$1", [id]);
  return { id, contact };
}
const archive = (ids: string[], on = true, actor = asAgent) => withTenant(actor, (tx) => archiveConversations(tx, actor.accountId, ids, on), getPrisma());
const query = (filter: InboxFilter) => ({ ...parseListQuery(new URLSearchParams()), filter });
const list = (filter: InboxFilter, actor = asOwner) => listInboxConversations(actor, query(filter));
const ids = async (filter: InboxFilter, actor = asOwner) => (await list(filter, actor)).conversations.map((row) => row.id);
const state = async (id: string) => (await q('SELECT status, unread_count, archived_at, resolved_at FROM conversations WHERE id=$1', [id])).rows[0];

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('archived chats (v3.0-a)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, otherA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Archive','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Archive A',$2),($3,'Archive B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')",
      [A, ownerA, agentA, otherA, B, ownerB]);
    label = (await q("INSERT INTO conversation_labels(account_id,name) VALUES($1,'Archive label') RETURNING id::text", [A])).rows[0].id;
  });
  beforeEach(() => vi.stubEnv('INBOX_ARCHIVE_ENABLED', 'true'));
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM conversations WHERE account_id = ANY($1::uuid[])', [[A, B]]);
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, otherA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('archives a resolved chat, counts it as read, and leaves an open one alone', async () => {
    const closed = await chat('closed'), open = await chat('open');
    expect(await archive([closed.id, open.id])).toEqual([closed.id]);
    expect(await state(closed.id)).toMatchObject({ status: 'closed', unread_count: 0, archived_at: expect.any(Date) });
    expect(await state(open.id)).toMatchObject({ status: 'open', unread_count: 2, archived_at: null });
    expect(await archive([closed.id])).toEqual([]);
  });

  it('shows an archived chat only in the Archived view, and counts it nowhere else', async () => {
    const archived = await chat('closed'), closed = await chat('closed');
    for (const c of [archived, closed]) await q('INSERT INTO conversation_label_links(account_id,conversation_id,label_id) VALUES($1,$2,$3)', [A, c.id, label]);
    await archive([archived.id]);
    for (const filter of ['all', 'closed', 'lifecycle-resolved', labelFilter(label)] as const) expect(await ids(filter), filter).toEqual([closed.id]);
    const page = await list('archived');
    expect(page.conversations.map((row) => row.id)).toEqual([archived.id]);
    expect(page.conversations[0].archived_at).toBeTruthy();
    expect(page.features?.archive).toBe(true);
    expect(page.counts?.views).toMatchObject({ all: 1, closed: 1 });
    expect(page.counts?.total).toBe(1);
    // A realtime check in a normal view drops it.
    expect((await matchInboxConversations(asOwner, query('closed'), { ids: [archived.id, closed.id] })).removedIds).toEqual([archived.id]);
  });

  it('stays in Archived for a member who snoozed it, and in no other view', async () => {
    const c = await chat('closed');
    await q(`INSERT INTO conversation_reminders(account_id,conversation_id,user_id,kind,remind_at) VALUES($1,$2,$3,'snooze',now()+interval '1 day')`, [A, c.id, ownerA]);
    expect([await ids('reminders'), await ids('closed')]).toEqual([[c.id], []]);
    await archive([c.id]);
    const page = await list('archived');
    expect(page.conversations.map((row) => row.id)).toEqual([c.id]);
    expect(page.counts?.total).toBe(1);
    for (const filter of ['reminders', 'all', 'closed'] as const) expect(await ids(filter), filter).toEqual([]);
    expect((await matchInboxConversations(asOwner, query('archived'), { ids: [c.id] })).removedIds).toEqual([]);
  });

  it('comes back on a new customer message, and a later resolve does not hide it again', async () => {
    const c = await chat('closed');
    await archive([c.id]);
    await ingestInboundMessage({ accountId: A, userId: ownerA, contactId: c.contact, conversationId: c.id, metaMessageId: `wamid.${randomUUID()}`,
      contentType: 'text', contentText: 'hello again', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null,
      createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false });
    expect([await ids('all'), await ids('archived')]).toEqual([[c.id], []]);
    await withTenant(asAgent, (tx) => resolveConversations(tx, A, [c.id]), getPrisma());
    const row = await state(c.id);
    expect(row.archived_at.getTime()).toBeLessThan(row.resolved_at.getTime());
    expect([await ids('closed'), await ids('archived')]).toEqual([[c.id], []]);
    expect(await archive([c.id])).toEqual([c.id]);
    expect([await ids('closed'), await ids('archived')]).toEqual([[], [c.id]]);
    expect(await archive([c.id], false)).toEqual([c.id]);
    expect((await state(c.id)).archived_at).toBeNull();
    expect(await ids('closed')).toEqual([c.id]);
  });

  it('leaves a spam chat in Spam: it cannot be archived, and an archived chat marked spam shows there', async () => {
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    const spam = await chat('closed'), later = await chat('closed');
    await archive([later.id]);
    await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id = ANY($1::uuid[])", [[spam.id, later.id]]);
    expect(await archive([spam.id])).toEqual([]);
    expect((await state(spam.id)).archived_at).toBeNull();
    expect((await ids('spam')).sort()).toEqual([spam.id, later.id].sort());
    expect((await list('all')).counts?.spam).toBe(2);
    expect([await ids('archived'), await ids('all')]).toEqual([[], []]);
    expect((await matchInboxConversations(asOwner, query('spam'), { ids: [later.id] })).conversations.map((row) => row.id)).toEqual([later.id]);
    // With spam protection off, spam_at means nothing: the chat can be archived.
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
    expect(await archive([spam.id])).toEqual([spam.id]);
  });

  it('archives a chat resolved after the archive transaction began', async () => {
    const c = await chat('open');
    const changed = await withTenant(asAgent, async (tx) => {
      await tx.$queryRaw`SELECT now()`;
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.id]);
      return archiveConversations(tx, A, [c.id], true);
    }, getPrisma());
    expect(changed).toEqual([c.id]);
    expect(await ids('archived')).toEqual([c.id]);
  });

  it('means nothing while the switch is off', async () => {
    const c = await chat('closed');
    await archive([c.id]);
    vi.stubEnv('INBOX_ARCHIVE_ENABLED', '');
    const page = await list('all');
    expect(page.conversations.map((row) => row.id)).toEqual([c.id]);
    expect(page.conversations[0]).not.toHaveProperty('archived_at');
    expect(page.features).toBeUndefined();
    expect(await ids('archived')).toEqual([]);
  });

  it("never touches another workspace's chat or one hidden from the agent", async () => {
    const foreign = await chat('closed', B, ownerB), hidden = await chat('closed', A, ownerA, otherA);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    expect(await archive([foreign.id, hidden.id])).toEqual([]);
    for (const c of [foreign, hidden]) expect((await state(c.id)).archived_at).toBeNull();
    await archive([foreign.id], true, asB);
    expect(await archive([foreign.id], false, asOwner)).toEqual([]);
    expect(await ids('archived')).toEqual([]);
    expect(await ids('archived', asB)).toEqual([foreign.id]);
  });

  it('works in bulk: resolved ones only, audited with ids, and the whole Archived view at once', async () => {
    const closed = await chat('closed'), second = await chat('closed'), open = await chat('open'), foreign = await chat('closed', B, ownerB);
    const result = await bulkConversationAction(asAgent, { action: { type: 'archive' }, target: { ids: [closed.id, second.id, open.id, foreign.id] } });
    expect(result).toEqual({ matched: 3, changed: 2, refusedIds: [foreign.id] });
    const audit = (await q("SELECT user_id::text, metadata FROM audit_logs WHERE account_id=$1 AND action='inbox.bulk_archive'", [A])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBe(agentA);
    expect([...audit[0].metadata.conversation_ids].sort()).toEqual([closed.id, second.id].sort());
    const all = await bulkConversationAction(asAgent, { action: { type: 'unarchive' }, target: { query: listQueryParams(query('archived')).toString() } });
    expect(all).toMatchObject({ matched: 2, changed: 2 });
    expect(await ids('archived')).toEqual([]);
  });

  it('refuses more than the bulk limit at once', async () => {
    const over = MAX_BULK_CONVERSATIONS + 1;
    await q(`WITH people AS (INSERT INTO contacts(account_id,user_id,phone,name)
        SELECT $1,$2,'94${seed}' || lpad(g::text,5,'0'),'Many' FROM generate_series(1,$3::int) g RETURNING id)
      INSERT INTO conversations(account_id,user_id,contact_id,status) SELECT $1,$2,id,'closed' FROM people`, [A, ownerA, over]);
    await expect(bulkConversationAction(asOwner, { action: { type: 'archive' }, target: { query: listQueryParams(query('closed')).toString() } }))
      .rejects.toMatchObject({ code: 'too_many', matched: over });
    expect((await q('SELECT count(*)::int AS n FROM conversations WHERE account_id=$1 AND archived_at IS NOT NULL', [A])).rows[0].n).toBe(0);
  });
});
