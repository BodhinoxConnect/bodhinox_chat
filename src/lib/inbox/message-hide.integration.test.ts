// v2.4-j on PostgreSQL: hiding a message from the team. Agents hide, admins and owners still read and can unhide;
// every agent and viewer read path (thread, search, inbox list search, chat export, message log text, agent-triggered
// AI transcript and context, voice transcripts) leaves
// the row out; the worker, owners and admins keep it. Audited without content; tenant-isolated; the read filters run
// only while HIDE_MESSAGE_ENABLED is on (off: hidden rows show again). Runs against the disposable test database only (CI and test:all:local).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import type { QuerySpec } from '@/lib/data/types';
import { executeQuery } from '@/lib/repositories/crm';
import { buildConversationContext } from '@/lib/ai/context';
import { createAdminClient } from '@/lib/data/admin';
import { createScopedClient } from '@/lib/data/server';
import { ForbiddenError } from '@/lib/auth/errors';
import { getWorkspaceChannels } from '@/lib/channels/workspace';
import { messageLogRows } from '@/lib/reports/message-log';
import { exportConversation } from './conversation-actions';
import { HIDDEN_PREVIEW } from './hidden-message';
import { hideMessage, unhideMessage } from './message-hide';
import { parseInboxSearchParams, searchInboxMessages } from './search';
import { loadTranscript } from '@/lib/ai/context-providers/conversation';
import type { ContextRequest } from '@/lib/ai/context-providers/core';
import { listConversationTranscripts, messageIsVisible } from '@/lib/ai/transcribe/repo';
import { listInboxConversations } from './conversation-list';
import { parseListQuery } from './inbox-filters';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, viewerA, ownerB];
const asAdmin: TenantContext = { accountId: A, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: A, userId: agentA, role: 'agent' };
const asViewer: TenantContext = { accountId: A, userId: viewerA, role: 'viewer' };
const asOwnerB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let serial = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);
const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];

async function chat(accountId: string, userId: string, assignee: string | null = null) {
  const contact = await one('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [accountId, userId, `9197${seed}${String(++serial).padStart(2, '0')}`, 'Hide test']);
  return (await one(`INSERT INTO conversations(account_id,user_id,contact_id,status,assigned_agent_id,last_message_text,last_message_at)
    VALUES($1,$2,$3,'open',$4,'newest',now()) RETURNING id`, [accountId, userId, contact.id, assignee])).id as string;
}
let minute = 0;
async function message(accountId: string, conversationId: string, over: Record<string, unknown> = {}) {
  const word = `zh${seed}w${++serial}`;
  const id = (await one(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,created_at,
      deleted_by_customer_at) VALUES($1,$2,$6,'text',$3,'delivered',now() - interval '2 hours' + $4 * interval '1 minute',$5) RETURNING id`,
    [accountId, conversationId, `${word} secret`, ++minute, over.deleted ? new Date() : null, over.sender ?? 'customer'])).id as string;
  return { id, word };
}
const thread = async (ctx: TenantContext, conversationId: string) => ((await executeQuery({
  resource: 'messages', operation: 'select', projection: 'id,hidden_at,hidden_by', filters: [{ field: 'conversation_id', op: 'eq', value: conversationId }],
} as QuerySpec, ctx, true)).data ?? []) as { id: string; hidden_at: string | null; hidden_by: string | null }[];
const search = (ctx: TenantContext, word: string) => withTenant(ctx, (tx) => searchInboxMessages(tx,
  { accountId: ctx.accountId, userId: ctx.userId!, role: ctx.role! }, parseInboxSearchParams(new URLSearchParams({ q: word }), ctx.userId!)));
const hide = (ctx: TenantContext, id: string) => withTenant(ctx, (tx) => hideMessage(tx, ctx, id));
const unhide = (ctx: TenantContext, id: string) => withTenant(ctx, (tx) => unhideMessage(tx, ctx, id));
const audits = (id: string) => q('SELECT action, user_id, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY created_at, action', [A, id]).then((r) => r.rows);

describe('hide a message from the team (v2.4-j)', () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Hide test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Hide A',$2),($3,'Hide B',$4)", [A, ownerA, B, ownerB]);
    await q(`INSERT INTO account_memberships(account_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`,
      [A, ownerA, adminA, agentA, viewerA, B, ownerB]);
  });
  beforeEach(() => { vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true'); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('hides from agents, keeps it for admins, audits without content and unhides for admins only', async () => {
    const c = await chat(A, ownerA);
    const m = await message(A, c);
    const other = await message(A, c);
    expect(await hide(asAgent, m.id)).toBe('hidden');
    expect((await thread(asAgent, c)).map((r) => r.id)).toEqual([other.id]);
    expect((await thread(asViewer, c)).map((r) => r.id)).toEqual([other.id]);
    expect((await thread(asAdmin, c)).find((r) => r.id === m.id)).toMatchObject({ hidden_by: agentA });
    expect((await thread(asAdmin, c)).find((r) => r.id === m.id)?.hidden_at).toBeTruthy();
    const [hidden] = await audits(m.id);
    expect(hidden).toMatchObject({ action: 'inbox.message_hidden', user_id: agentA, metadata: { conversation_id: c } });
    expect(JSON.stringify(hidden)).not.toContain('secret');

    expect(await hide(asAdmin, m.id)).toBe('already');
    expect(await hide(asAgent, m.id)).toBe('not_found');
    await expect(unhide(asAgent, m.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(hide(asViewer, other.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await unhide(asAdmin, m.id)).toBe('shown');
    expect(await unhide(asAdmin, m.id)).toBe('already');
    expect((await audits(m.id)).map((r) => r.action)).toEqual(['inbox.message_hidden', 'inbox.message_unhidden']);
    expect((await thread(asAgent, c)).map((r) => r.id).sort()).toEqual([m.id, other.id].sort());
  });

  it('takes the first message kept for segments along, and only that one (S7c)', async () => {
    const c = await chat(A, ownerA);
    const first = await message(A, c), later = await message(A, c);
    const mine = `c.id=(SELECT contact_id FROM conversations WHERE id='${c}')`;
    await q(`UPDATE contacts c SET first_message_text=(SELECT content_text FROM messages WHERE id=$1) WHERE ${mine}`, [first.id]);
    const kept = async () => (await one(`SELECT first_message_text AS t FROM contacts c WHERE ${mine}`)).t;
    expect(await hide(asAgent, later.id)).toBe('hidden');
    expect(await kept()).toBe(`${first.word} secret`);
    expect(await hide(asAgent, first.id)).toBe('hidden');
    expect(await kept()).toBeNull();
  });

  it('lets no viewer write the columns and keeps the pair check', async () => {
    const c = await chat(A, ownerA);
    const m = await message(A, c);
    const changed = await withTenant(asViewer, (tx) =>
      tx.$executeRaw`UPDATE messages SET hidden_at=now(), hidden_by=${viewerA}::uuid WHERE account_id=${A}::uuid AND id=${m.id}::uuid`)
      .catch(() => 0);
    expect(changed).toBe(0);
    expect((await one('SELECT hidden_at FROM messages WHERE id=$1', [m.id])).hidden_at).toBeNull();
    await expect(q('UPDATE messages SET hidden_at=now() WHERE id=$1', [m.id])).rejects.toThrow(/messages_hidden_pair_check/);
  });

  it('refuses a deleted message and a chat the agent cannot see', async () => {
    const c = await chat(A, ownerA);
    const gone = await message(A, c, { deleted: true });
    expect(await hide(asAgent, gone.id)).toBe('deleted');
    const elsewhere = await chat(A, ownerA, adminA);
    const m = await message(A, elsewhere);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned_or_team'", [A]);
    try {
      expect(await hide(asAgent, m.id)).toBe('not_found');
    } finally {
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [A]);
    }
    expect((await one('SELECT hidden_at FROM messages WHERE id=$1', [m.id])).hidden_at).toBeNull();
  });

  it('marks the preview only when the hidden message is the newest', async () => {
    const c = await chat(A, ownerA);
    const older = await message(A, c);
    const newest = await message(A, c);
    await hide(asAgent, older.id);
    expect((await one('SELECT last_message_text FROM conversations WHERE id=$1', [c])).last_message_text).toBe('newest');
    await hide(asAgent, newest.id);
    expect((await one('SELECT last_message_text FROM conversations WHERE id=$1', [c])).last_message_text).toBe(HIDDEN_PREVIEW);
  });

  it('stays inside the tenant', async () => {
    const c = await chat(A, ownerA);
    const m = await message(A, c);
    expect(await hide(asOwnerB, m.id)).toBe('not_found');
    expect((await one('SELECT hidden_at FROM messages WHERE id=$1', [m.id])).hidden_at).toBeNull();
    const cb = await chat(B, ownerB);
    const mb = await message(B, cb);
    await hide(asAgent, m.id);
    expect((await thread(asOwnerB, cb)).map((r) => r.id)).toEqual([mb.id]);
    expect(await hide(asAgent, mb.id)).toBe('not_found');
  });

  it('leaves hidden rows out of search, the agent export, message log text and agent AI context, but not for the worker', async () => {
    const c = await chat(A, ownerA);
    // Agent-sent, so the message log (outbound only) lists them too.
    const m = await message(A, c, { sender: 'agent' });
    const kept = await message(A, c, { sender: 'agent' });
    await hide(asAgent, m.id);
    expect((await search(asAgent, m.word)).results).toEqual([]);
    expect((await search(asAdmin, m.word)).results).toEqual([]);
    expect((await search(asAgent, kept.word)).results.map((hit) => hit.message_id)).toEqual([kept.id]);

    const agentCsv = (await withTenant(asAgent, (tx) => exportConversation(tx, asAgent, c))).csv;
    expect(agentCsv).not.toContain(m.word);
    expect(agentCsv).toContain(kept.word);
    expect((await withTenant(asAdmin, (tx) => exportConversation(tx, asAdmin, c))).csv).toContain(m.word);

    const log = await withTenant(asAdmin, (tx) => messageLogRows(tx, A, {
      from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 60_000), channel: null, whatsappConfigId: null,
      source: null, status: null, contactIds: null, cursor: null, limit: 500,
    }, { withText: true }));
    const row = (id: string) => log.rows.find((r) => r.id === id);
    expect(row(m.id)).toBeDefined();
    expect(row(m.id)?.content_text ?? null).toBeNull();
    expect(row(kept.id)?.content_text).toContain(kept.word);

    const agentAi = (await buildConversationContext(createScopedClient(asAgent), c, 20)).map((x) => x.content).join(' ');
    expect(agentAi).not.toContain(m.word);
    expect(agentAi).toContain(kept.word);
    const workerAi = (await buildConversationContext(createAdminClient({ accountId: A }), c, 20)).map((x) => x.content).join(' ');
    expect(workerAi).toContain(m.word);
  });

  it('leaves hidden rows out of the agent AI transcript, voice transcripts and the inbox list search', async () => {
    const c = await chat(A, ownerA);
    const m = await message(A, c);
    const kept = await message(A, c);
    await q("INSERT INTO message_transcripts(account_id,message_id,status,text) VALUES($1,$2,'ready',$3),($1,$4,'ready',$5)",
      [A, m.id, `${m.word} spoken`, kept.id, `${kept.word} spoken`]);
    await hide(asAgent, m.id);

    // Agent-triggered assist (suggest, summarise, rewrite, translate) reads loadTranscript; the job path (userId null) keeps it.
    const request = (userId: string | null, role: ContextRequest['role']): ContextRequest => ({ accountId: A, userId, role, audience: 'staff', conversationId: c });
    const text = async (r: ContextRequest) => ((await loadTranscript(r))?.messages ?? []).map((x) => x.text).join(' ');
    const agentText = await text(request(agentA, 'agent'));
    expect(agentText).not.toContain(m.word);
    expect(agentText).toContain(kept.word);
    expect(await text(request(viewerA, 'viewer'))).not.toContain(m.word);
    expect(await text(request(adminA, 'admin'))).toContain(m.word);
    expect(await text(request(null, 'owner'))).toContain(m.word);

    const transcripts = (ctx: TenantContext) => withTenant(ctx, (tx) => listConversationTranscripts(tx, A, c)).then((rows) => rows.map((r) => r.message_id));
    expect(await transcripts(asAgent)).toEqual([kept.id]);
    expect((await transcripts(asAdmin)).sort()).toEqual([m.id, kept.id].sort());
    expect(await withTenant(asAgent, (tx) => messageIsVisible(tx, A, m.id))).toBe(false);
    expect(await withTenant(asAdmin, (tx) => messageIsVisible(tx, A, m.id))).toBe(true);

    const listed = async (ctx: TenantContext, word: string) => (await listInboxConversations(ctx,
      { ...parseListQuery(new URLSearchParams()), search: word })).conversations.map((row) => String(row.id));
    expect(await listed(asAgent, m.word)).not.toContain(c);
    expect(await listed(asAdmin, m.word)).not.toContain(c);
    expect(await listed(asAgent, kept.word)).toContain(c);
  });

  it('runs the pre-v2.4-j reads with the switch off (hidden rows show again), and offers no hide then', async () => {
    const c = await chat(A, ownerA);
    const m = await message(A, c);
    await hide(asAgent, m.id);
    vi.stubEnv('HIDE_MESSAGE_ENABLED', '');
    expect((await thread(asAgent, c)).map((r) => r.id)).toEqual([m.id]);
    expect((await search(asAgent, m.word)).results.map((hit) => hit.message_id)).toEqual([m.id]);
    expect(await withTenant(asAdmin, (tx) => getWorkspaceChannels(tx, A, {}))).not.toHaveProperty('hideMessages');
  });
});
