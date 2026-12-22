// Stage 5 (5D) on PostgreSQL: automations that resume by themselves.
// - A timed pause records its end and who paused; once its time passes it
//   reads as not paused and the next read clears the flag, so the next inbound
//   reaches flows and automations again.
// - conversations_pause_reset: a write of bot_paused by any older path (AI
//   handoff, flows, the browser) means "until resumed" as before Stage 5, and a
//   resume clears the time and the author.
// - An agent reply with the default setting pauses until resumed (unchanged);
//   with agent_reply_pause_minutes it pauses for that long, never shortening a
//   longer pause and never turning an until-resumed pause into a timed one.
// - The pause writers act only on the given workspace's rows, and an agent can
//   pause as themselves under RLS.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  clearExpiredPause,
  pauseAutomations,
  pauseForAgentReplyNow,
  resumeAutomations,
  resumeFromInbox,
} from './automation-pause';
import { botRepliesPaused } from '@/lib/whatsapp/bot-pause';
import { encrypt } from '@/lib/whatsapp/encryption';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-6);
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
let n = 0;

async function conversation(account: string, user: string): Promise<{ id: string; contact: string }> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Pause') RETURNING id",
    [account, user, `1418${seed}${++n}0`])).rows[0].id;
  const id = (await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [account, user, contact])).rows[0].id;
  return { id, contact };
}
const state = async (id: string) => (await q(
  'SELECT bot_paused, bot_paused_until, bot_paused_by::text AS bot_paused_by FROM conversations WHERE id=$1', [id])).rows[0] as
  { bot_paused: boolean; bot_paused_until: Date | null; bot_paused_by: string | null };
/** An explicit timed pause written as the 5D writers do (the trigger keeps the time). */
async function pausedUntil(id: string, until: string, by: string | null = ownerA): Promise<void> {
  await q('BEGIN');
  await q("SELECT set_config('app.pause_explicit', 'on', true)");
  await q('UPDATE conversations SET bot_paused=true, bot_paused_until=$2::timestamptz, bot_paused_by=$3 WHERE id=$1', [id, until, by]);
  await q('COMMIT');
}
const minutesFromNow = (date: Date | null) => (date ? Math.round((date.getTime() - Date.now()) / 60_000) : null);
const setting = (minutes: number | null) => q(`INSERT INTO workspace_inbox_settings(account_id,agent_reply_pause_minutes) VALUES($1,$2)
  ON CONFLICT (account_id) DO UPDATE SET agent_reply_pause_minutes=EXCLUDED.agent_reply_pause_minutes`, [A, minutes]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('timed pause of automated replies (Stage 5)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, agentA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Pause','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Pause A',$2),($3,'Pause B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')",
      [A, ownerA, agentA, B, ownerB]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, ownerB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('pauses for a length and records who, as the agent under RLS', async () => {
    const c = await conversation(A, ownerA);
    const paused = await withTenant({ accountId: A, userId: agentA, role: 'agent' }, (tx) =>
      pauseAutomations(A, { conversationId: c.id, minutes: 180, byUserId: agentA }, tx), getPrisma());
    expect(paused).toBe(1);
    const row = await state(c.id);
    expect(row.bot_paused).toBe(true);
    expect(row.bot_paused_by).toBe(agentA);
    expect(minutesFromNow(row.bot_paused_until)).toBeGreaterThanOrEqual(179);
    expect(await botRepliesPaused(A, c.id)).toBe(true);
  });

  it('pauses all of a contact’s conversations, and resumes them with time and author cleared', async () => {
    const c = await conversation(A, ownerA);
    // The same contact on Instagram: one WhatsApp conversation per contact and number is allowed.
    const ig = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'pause_shop',$3,$4,$5) RETURNING id`,
      [A, `84${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], ownerA])).rows[0].id;
    const second = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id)
      VALUES($1,$2,$3,'instagram',$4) RETURNING id`, [A, ownerA, c.contact, ig])).rows[0].id;
    expect(await pauseAutomations(A, { contactId: c.contact, minutes: null, byUserId: ownerA })).toBe(2);
    for (const id of [c.id, second]) expect(await state(id)).toEqual({ bot_paused: true, bot_paused_until: null, bot_paused_by: ownerA });
    expect(await resumeAutomations(A, { contactId: c.contact, byUserId: ownerA })).toBe(2);
    for (const id of [c.id, second]) expect(await state(id)).toEqual({ bot_paused: false, bot_paused_until: null, bot_paused_by: null });
  });

  it('a member’s Resume hands the chat back to the AI only where the AI answers the channel', async () => {
    const c = await conversation(A, ownerA);
    const held = () => q(`UPDATE conversations SET bot_paused=true, ai_autoreply_disabled=true, assigned_agent_id=$2, ai_reply_count=3,
      ai_handoff_summary='note' WHERE id=$1`, [c.id, agentA]);
    const row = async () => (await q(`SELECT bot_paused, ai_autoreply_disabled, assigned_agent_id::text AS assigned, ai_reply_count, ai_handoff_summary
      FROM conversations WHERE id=$1`, [c.id])).rows[0];
    const resume = (account = A) => withTenant({ accountId: account, userId: agentA, role: 'agent' }, (tx) =>
      resumeFromInbox(account, { conversationId: c.id, byUserId: agentA }, tx), getPrisma());
    const kept = { bot_paused: false, ai_autoreply_disabled: false, assigned: agentA, ai_reply_count: 3, ai_handoff_summary: 'note' };
    // No AI in the workspace, then AI on for Instagram only: this WhatsApp chat keeps its person.
    await held(); await resume(); expect(await row()).toEqual(kept);
    await q(`INSERT INTO ai_configs(account_id,created_by,provider,model,api_key,is_active,auto_reply_enabled,instagram_auto_reply_enabled)
      VALUES($1,$2,'openai','test','test-only',true,false,true)`, [A, ownerA]);
    await held(); await resume(); expect(await row()).toEqual(kept);
    await q('UPDATE ai_configs SET auto_reply_enabled=true WHERE account_id=$1', [A]);
    // Another workspace's resume reaches nothing here.
    await held(); await resume(B); expect((await row()).assigned).toBe(agentA);
    // A flow's resume never unassigns.
    await resumeAutomations(A, { conversationId: c.id, byUserId: null }); expect(await row()).toEqual(kept);
    await held(); await resume();
    expect(await row()).toEqual({ bot_paused: false, ai_autoreply_disabled: false, assigned: null, ai_reply_count: 0, ai_handoff_summary: null });
    await q('DELETE FROM ai_configs WHERE account_id=$1', [A]);
  });

  it('reads an expired pause as not paused and clears it, so the next inbound reaches the bots', async () => {
    const c = await conversation(A, ownerA);
    await pausedUntil(c.id, new Date(Date.now() - 60_000).toISOString());
    expect(await botRepliesPaused(A, c.id)).toBe(false);
    expect(await state(c.id)).toEqual({ bot_paused: false, bot_paused_until: null, bot_paused_by: null });
    // A running pause and an until-resumed pause are left alone.
    await pausedUntil(c.id, new Date(Date.now() + 3_600_000).toISOString());
    expect(await clearExpiredPause(A, c.id)).toBe(false);
    expect((await state(c.id)).bot_paused).toBe(true);
  });

  describe('a timed pause that ends by itself, on an assigned chat', () => {
    type Channel = 'whatsapp' | 'instagram' | 'webchat';
    const past = () => new Date(Date.now() - 60_000).toISOString();
    const ai = (account: string, user: string, on: Channel[], active = true) => q(`INSERT INTO ai_configs(account_id,created_by,provider,model,api_key,is_active,
        auto_reply_enabled,instagram_auto_reply_enabled,webchat_auto_reply_enabled) VALUES($1,$2,'openai','test','test-only',$3,$4,$5,$6)`,
      [account, user, active, on.includes('whatsapp'), on.includes('instagram'), on.includes('webchat')]);
    /** Assigned to the member who paused it, unless another author is given. */
    async function held(until = past(), account = A, user = ownerA, assignee = agentA, by = assignee) {
      const c = await conversation(account, user);
      await q("UPDATE conversations SET assigned_agent_id=$2, ai_reply_count=3, ai_handoff_summary='note' WHERE id=$1", [c.id, assignee]);
      await pausedUntil(c.id, until, by);
      return c;
    }
    const row = async (id: string) => (await q(`SELECT bot_paused, assigned_agent_id::text AS assigned, ai_reply_count, ai_handoff_summary, ai_autoreply_disabled
      FROM conversations WHERE id=$1`, [id])).rows[0];
    const agentMessage = (id: string, minutesAgo: number) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
      VALUES($1,$2,'agent','text','Hello',now()-make_interval(secs => $3::float8*60))`, [A, id, minutesAgo]);
    const released = { bot_paused: false, assigned: null, ai_reply_count: 0, ai_handoff_summary: null, ai_autoreply_disabled: false };
    const kept = { bot_paused: false, assigned: agentA, ai_reply_count: 3, ai_handoff_summary: 'note', ai_autoreply_disabled: false };
    afterEach(async () => { await q('DELETE FROM ai_configs WHERE account_id = ANY($1::uuid[])', [[A, B]]); });

    it('goes back to the AI when nobody has replied since, once', async () => {
      await ai(A, ownerA, ['whatsapp']);
      const c = await held();
      // The reply that started the pause is older than its end.
      await agentMessage(c.id, 30);
      expect(await clearExpiredPause(A, c.id)).toBe(true);
      expect(await row(c.id)).toEqual(released);
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.id, agentA]);
      expect(await clearExpiredPause(A, c.id)).toBe(false);
      expect((await row(c.id)).assigned).toBe(agentA);
      // The same through the check every automated send makes.
      const read = await held();
      expect(await botRepliesPaused(A, read.id)).toBe(false);
      expect(await row(read.id)).toEqual(released);
    });

    it('keeps a person other than the one who paused, also when assigned after the pause ended', async () => {
      await ai(A, ownerA, ['whatsapp']);
      const given = await held(past(), A, ownerA, agentA, ownerA);
      expect(await clearExpiredPause(A, given.id)).toBe(true);
      expect(await row(given.id)).toEqual(kept);
      expect((await state(given.id)).bot_paused_by).toBeNull();
      // The author held it when the pause ended; a manager then gave it to someone else before the next message.
      const later = await held(past(), A, ownerA, ownerA);
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [later.id, agentA]);
      expect(await botRepliesPaused(A, later.id)).toBe(false);
      expect(await row(later.id)).toEqual(kept);
    });

    it('keeps the person who replied after the pause ended', async () => {
      await ai(A, ownerA, ['whatsapp']);
      const c = await held();
      await agentMessage(c.id, 0.5);
      expect(await clearExpiredPause(A, c.id)).toBe(true);
      expect(await row(c.id)).toEqual(kept);
    });

    it('keeps the person when no member started the pause (a flow, or the phone app)', async () => {
      await ai(A, ownerA, ['whatsapp']);
      const c = await held();
      await pausedUntil(c.id, past(), null);
      expect(await clearExpiredPause(A, c.id)).toBe(true);
      expect(await row(c.id)).toEqual(kept);
    });

    it('keeps the person where the AI would not answer: no AI, AI off, or its auto-reply off for this chat', async () => {
      const none = await held();
      expect(await clearExpiredPause(A, none.id)).toBe(true);
      expect(await row(none.id)).toEqual(kept);
      await ai(A, ownerA, ['whatsapp'], false);
      const off = await held();
      expect(await clearExpiredPause(A, off.id)).toBe(true);
      expect(await row(off.id)).toEqual(kept);
      await q('UPDATE ai_configs SET is_active=true WHERE account_id=$1', [A]);
      const handedOff = await held();
      await q('UPDATE conversations SET ai_autoreply_disabled=true WHERE id=$1', [handedOff.id]);
      expect(await clearExpiredPause(A, handedOff.id)).toBe(true);
      expect(await row(handedOff.id)).toEqual({ ...kept, ai_autoreply_disabled: true });
    });

    it('reads the auto-reply switch of the chat’s own channel', async () => {
      const account = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'pause_end',$3,$4,$5) RETURNING id`, [A, `85${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic'], ownerA])).rows[0].id;
      const widget = (await q('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3) RETURNING id',
        [A, 'Pause', `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`])).rows[0].id;
      for (const channel of ['whatsapp', 'instagram', 'webchat'] as const) {
        for (const on of ['whatsapp', 'instagram', 'webchat'] as const) {
          await ai(A, ownerA, [on]);
          const c = await held();
          if (channel !== 'whatsapp') await q('UPDATE conversations SET channel=$2, instagram_account_id=$3, web_widget_id=$4 WHERE id=$1',
            [c.id, channel, channel === 'instagram' ? account : null, channel === 'webchat' ? widget : null]);
          expect(await clearExpiredPause(A, c.id)).toBe(true);
          expect((await row(c.id)).assigned, `${channel} chat, AI on for ${on}`).toBe(channel === on ? null : agentA);
          await q('DELETE FROM ai_configs WHERE account_id=$1', [A]);
        }
      }
    });

    it('leaves a running pause and one until resumed alone', async () => {
      await ai(A, ownerA, ['whatsapp']);
      const running = await held(new Date(Date.now() + 3_600_000).toISOString()), open = await held();
      await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [open.id]);
      expect((await state(open.id)).bot_paused_until).toBeNull();
      for (const c of [running, open]) {
        expect(await clearExpiredPause(A, c.id)).toBe(false);
        expect(await row(c.id)).toEqual({ ...kept, bot_paused: true });
      }
    });

    it("never uses or changes another workspace's rows", async () => {
      await ai(B, ownerB, ['whatsapp']);
      const mine = await held(), theirs = await held(past(), B, ownerB, ownerB);
      expect(await clearExpiredPause(A, theirs.id)).toBe(false);
      expect(await row(theirs.id)).toEqual({ ...kept, assigned: ownerB, bot_paused: true });
      expect(await clearExpiredPause(A, mine.id)).toBe(true);
      expect(await row(mine.id)).toEqual(kept);
    });
  });

  it('turns an older path’s write into "until resumed", as before Stage 5', async () => {
    const c = await conversation(A, ownerA);
    await pausedUntil(c.id, new Date(Date.now() - 60_000).toISOString());
    // e.g. the AI handing off, which sets bot_paused alone.
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [c.id]);
    expect((await state(c.id)).bot_paused_until).toBeNull();
    expect(await botRepliesPaused(A, c.id)).toBe(true);
    // The browser's old resume clears the author too.
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [c.id]);
    expect(await state(c.id)).toEqual({ bot_paused: false, bot_paused_until: null, bot_paused_by: null });
  });

  it('pauses on an agent reply until resumed by default, and for the workspace setting when set', async () => {
    const c = await conversation(A, ownerA);
    await pauseForAgentReplyNow(A, c.id, agentA);
    expect(await state(c.id)).toEqual({ bot_paused: true, bot_paused_until: null, bot_paused_by: agentA });

    const timed = await conversation(A, ownerA);
    await setting(60);
    try {
      await pauseForAgentReplyNow(A, timed.id, agentA);
      const row = await state(timed.id);
      expect(row.bot_paused).toBe(true);
      expect(minutesFromNow(row.bot_paused_until)).toBeGreaterThanOrEqual(59);
      // A longer running pause is never shortened.
      await pausedUntil(timed.id, new Date(Date.now() + 5 * 3_600_000).toISOString());
      await pauseForAgentReplyNow(A, timed.id, agentA);
      expect(minutesFromNow((await state(timed.id)).bot_paused_until)).toBeGreaterThanOrEqual(299);
      // An until-resumed pause stays until resumed.
      await pauseForAgentReplyNow(A, c.id, ownerA);
      expect(await state(c.id)).toEqual({ bot_paused: true, bot_paused_until: null, bot_paused_by: agentA });
    } finally {
      await setting(null);
    }
  });

  it("never touches another workspace's conversation", async () => {
    const other = await conversation(B, ownerB);
    expect(await pauseAutomations(A, { conversationId: other.id, minutes: 30, byUserId: ownerA })).toBe(0);
    expect(await pauseAutomations(A, { contactId: other.contact, minutes: 30, byUserId: ownerA })).toBe(0);
    await pauseForAgentReplyNow(A, other.id, ownerA);
    expect(await state(other.id)).toEqual({ bot_paused: false, bot_paused_until: null, bot_paused_by: null });
    const asAgent = await withTenant({ accountId: A, userId: agentA, role: 'agent' }, (tx) =>
      pauseAutomations(B, { conversationId: other.id, minutes: 30, byUserId: agentA }, tx), getPrisma());
    expect(asAgent).toBe(0);
  });
});
