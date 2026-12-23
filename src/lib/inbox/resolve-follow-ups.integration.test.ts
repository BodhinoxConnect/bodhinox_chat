// v3.0-a: a member's resolve gives the chat back to the bot (RESOLVE_HANDBACK_ENABLED), on a real PostgreSQL with the
// constrained app role: what is released, what is never replayed, and what stays as it was with the switches off.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { memberDetail, teamStats } from '@/lib/analytics/insights';
import { agentLeaderboard, conversationStats } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { agentDayRows } from '@/lib/analytics/reports';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { bulkConversationAction } from './bulk-actions';
import { resolveWithFollowUps } from './conversation-actions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), otherA = randomUUID(), ownerB = randomUUID();
type Actor = Required<Omit<TenantContext, 'clientIp'>>;
const asAgent: Actor = { accountId: A, userId: agentA, role: 'agent' };
const seed = String(Date.now()).slice(-7);
let db: pg.Client;
let n = 0;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);

/** A chat a person holds: assigned, paused, the AI switched off for it, three AI replies counted. */
async function heldChat(account = A, user = ownerA, assignee: string | null = agentA): Promise<{ id: string; contact: string }> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Resolve') RETURNING id::text", [account, user, `91${seed}${100 + ++n}`])).rows[0].id;
  const id = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,status,assigned_agent_id,bot_paused,ai_autoreply_disabled,ai_reply_count,ai_handoff_summary)
    VALUES($1,$2,$3,'open',$4,true,true,3,'note') RETURNING id::text`, [account, user, contact, assignee])).rows[0].id;
  return { id, contact };
}
const row = async (id: string) => (await q(`SELECT status, lifecycle_state, assigned_agent_id::text AS assigned, bot_paused, ai_autoreply_disabled,
  ai_reply_count, ai_handoff_summary FROM conversations WHERE id=$1`, [id])).rows[0];
const jobTypes = async (account = A) => (await q('SELECT type FROM jobs WHERE tenant_id=$1 ORDER BY type', [account])).rows.map((r) => r.type as string);
const say = (id: string, sender: string, count: number, account = A) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
  SELECT $1,$2,$3,'text','hello', now() - (g || ' minutes')::interval FROM generate_series(1,$4::int) g`, [account, id, sender, count]);
const ai = (on: boolean) => q(`INSERT INTO ai_configs(account_id,created_by,provider,model,api_key,is_active,auto_reply_enabled)
  VALUES($1,$2,'openai','test','test-only',true,$3)`, [A, ownerA, on]);
const setting = (column: 'resolve_handback_enabled' | 'resolve_summary_enabled', on: boolean) => q(`INSERT INTO workspace_inbox_settings(account_id,${column})
  VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET ${column}=EXCLUDED.${column}`, [A, on]);
const resolve = (id: string, actor: Actor = asAgent, bulk = false) =>
  withTenant(actor, (tx) => resolveWithFollowUps(tx, actor.accountId, [id], { bulk }), getPrisma());

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('resolve hands back to the bot (v3.0-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, otherA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Resolve','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Resolve A',$2),($3,'Resolve B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')",
      [A, ownerA, agentA, otherA, B, ownerB]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [A]);
    await q('DELETE FROM ai_configs WHERE account_id=$1', [A]);
    await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, otherA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  const held = { assigned: agentA, bot_paused: true, ai_autoreply_disabled: true, ai_reply_count: 3, ai_handoff_summary: 'note' };
  const released = { status: 'closed', lifecycle_state: 'resolved', assigned: null, bot_paused: false, ai_autoreply_disabled: false, ai_reply_count: 0, ai_handoff_summary: null };

  it('only closes the chat while the switches are off', async () => {
    await ai(true);
    await setting('resolve_summary_enabled', true);
    const chat = await heldChat();
    await say(chat.id, 'customer', 8);
    const before = await jobTypes();
    expect(await resolve(chat.id)).toEqual({ changed: [chat.id], handedBack: [], summaryQueued: 0 });
    expect(await row(chat.id)).toEqual({ status: 'closed', lifecycle_state: 'resolved', ...held });
    expect(await jobTypes()).toEqual(before);
  });

  it('releases the chat where the AI answers, and the handling log still names who held it', async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    await ai(true);
    const chat = await heldChat();
    expect(await resolve(chat.id)).toEqual({ changed: [chat.id], handedBack: [chat.id], summaryQueued: 0 });
    expect(await row(chat.id)).toEqual(released);
    const events = (await q(`SELECT kind, from_user_id::text AS "from", to_user_id::text AS "to" FROM conversation_handling_events
      WHERE conversation_id=$1 AND kind IN ('resolved','unassigned')`, [chat.id])).rows;
    expect(events).toHaveLength(2);
    expect(events.find((e) => e.kind === 'resolved').to).toBe(agentA);
    expect(events.find((e) => e.kind === 'unassigned').from).toBe(agentA);
    // Resolved already: nothing happens again.
    expect(await resolve(chat.id)).toEqual({ changed: [], handedBack: [], summaryQueued: 0 });
  });

  it('keeps the person where no AI answers the channel, and only unpauses', async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    const kept = { status: 'closed', lifecycle_state: 'resolved', assigned: agentA, bot_paused: false, ai_autoreply_disabled: false, ai_reply_count: 3, ai_handoff_summary: 'note' };
    for (const configured of [false, true]) {
      if (configured) await ai(false);
      const chat = await heldChat();
      expect((await resolve(chat.id)).handedBack).toEqual([chat.id]);
      expect(await row(chat.id)).toEqual(kept);
    }
  });

  it('keeps the credit for the resolve with the member who held the chat, in every per-member figure', async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    await ai(true);
    const team = (await q("INSERT INTO teams(account_id,name) VALUES($1,'Resolvers') RETURNING id::text", [A])).rows[0].id;
    await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3)', [A, team, agentA]);
    const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    const credit = (user: string) => withTenant(asAgent, async (tx) => {
      const range = parseRange({ from: day(1), to: day(0) }, 'UTC');
      const member = (await teamStats(tx, A, range)).find((r) => r.userId === user)!;
      return {
        leaderboard: (await agentLeaderboard(tx, A, range)).find((r) => r.userId === user)!.resolved,
        report: (await agentDayRows(tx, A, range)).filter((r) => r.userId === user).reduce((sum, r) => sum + r.resolved, 0),
        team: member.resolved, newChats: member.newC, detail: (await memberDetail(tx, A, range, user))!.totals.resolved,
        byTeam: (await conversationStats(tx, A, range, { teamId: team })).resolution.resolved,
      };
    }, getPrisma());
    const plus = (figures: Awaited<ReturnType<typeof credit>>, n: number) =>
      Object.fromEntries(Object.entries(figures).map(([key, value]) => [key, value + n]));
    const before = await credit(agentA), other = await credit(otherA);
    // Resolved by a teammate: the credit goes to who held it, as without the handback.
    const chat = await heldChat();
    expect((await resolve(chat.id, { ...asAgent, userId: otherA })).handedBack).toEqual([chat.id]);
    expect((await row(chat.id)).assigned).toBeNull();
    expect(await credit(agentA)).toEqual(plus(before, 1));
    expect(await credit(otherA)).toEqual({ ...other, byTeam: other.byTeam + 1 });
    // Unassigned by hand later, not by the resolve: nobody's, as before this switch.
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', '');
    const kept = await heldChat();
    await resolve(kept.id);
    expect(await credit(agentA)).toEqual(plus(before, 2));
    await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [kept.id]);
    expect(await credit(agentA)).toEqual(plus(before, 1));
  });

  it('does nothing more than close when the workspace turned it off', async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    await ai(true);
    await setting('resolve_handback_enabled', false);
    const chat = await heldChat();
    expect((await resolve(chat.id)).handedBack).toEqual([]);
    expect(await row(chat.id)).toMatchObject({ status: 'closed', ...held });
  });

  it('never replays an old message, and gives the next one to the bot once', async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    await ai(true);
    const chat = await heldChat();
    await say(chat.id, 'customer', 2); // the customer is still waiting for an answer
    const counts = async () => (await q(`SELECT (SELECT count(*)::int FROM messages WHERE conversation_id=$1) AS messages,
      (SELECT count(*)::int FROM outbound_intents WHERE account_id=$2) AS intents,
      (SELECT count(*)::int FROM jobs WHERE tenant_id=$2 AND type ~ '^(inbound\\.actions|ai\\.|automation\\.|flow\\.)') AS bot_jobs`, [chat.id, A])).rows[0];
    const before = await counts();
    await resolve(chat.id);
    expect(await counts()).toEqual(before);

    const input = { accountId: A, userId: ownerA, contactId: chat.contact, conversationId: chat.id, metaMessageId: `wamid.${randomUUID()}`,
      contentType: 'text', contentText: 'one more thing', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null,
      createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false };
    const { messageId } = await ingestInboundMessage(input);
    await ingestInboundMessage(input); // a redelivery
    const jobs = (await q("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='inbound.actions'", [A])).rows;
    expect(jobs.map((job) => job.payload.messageId)).toEqual([messageId]);
    // What the AI's gate reads: open, nobody's, not paused, AI on, a fresh reply count.
    expect(await row(chat.id)).toMatchObject({ status: 'open', assigned: null, bot_paused: false, ai_autoreply_disabled: false, ai_reply_count: 0 });
  });

  it("leaves another workspace's chat and one hidden from the agent alone", async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    await ai(true);
    const foreign = await heldChat(B, ownerB, ownerB);
    const hidden = await heldChat(A, ownerA, otherA);
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned_or_team')", [A]);
    for (const chat of [foreign, hidden]) {
      expect(await resolve(chat.id)).toEqual({ changed: [], handedBack: [], summaryQueued: 0 });
      expect(await row(chat.id)).toMatchObject({ status: 'open', bot_paused: true, ai_reply_count: 3 });
    }
  });

  it('a bulk resolve hands back too, and never queues a summary, even for one chat', async () => {
    vi.stubEnv('RESOLVE_HANDBACK_ENABLED', 'true');
    vi.stubEnv('RESOLVE_SUMMARY_ENABLED', 'true');
    await ai(true);
    await setting('resolve_summary_enabled', true);
    for (const size of [1, 2]) {
      const chats = [];
      for (let i = 0; i < size; i++) chats.push(await heldChat());
      for (const chat of chats) await say(chat.id, 'customer', 8);
      const result = await bulkConversationAction(asAgent, { action: { type: 'resolve' }, target: { ids: chats.map((c) => c.id) } });
      expect(result).toMatchObject({ matched: size, changed: size });
      for (const chat of chats) expect(await row(chat.id)).toEqual(released);
    }
    expect(await jobTypes()).not.toContain('inbox.resolve_summary');
  });
});
