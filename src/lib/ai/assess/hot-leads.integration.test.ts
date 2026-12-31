// v3.4-a on a real PostgreSQL: the hot lead alert and its 7-day memory, who is told, the routing step after a crossing, the scoring rules
// and their access, and the widened event checks. No AI provider: the model's answer is a test transport.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { applyInboundLifecycle } from '@/lib/inbox/lifecycle';
import { createRoutingRule, parseRoutingRuleInput, updateRoutingRule, type AssignTo, type RoutingConditions } from '@/lib/inbox/routing';
import { createNotification, NOTIFICATION_EVENTS } from '@/lib/inbox/notify';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { createFakeTransport, setAiTransportForTests } from '../providers/fake';
import { storeHotLead } from './hot-lead';
import { handleAssessConversationJob } from './job';
import { readLeadRules, saveLeadRules } from './lead-rules';
import { replaceAssessment, type NewAssessment } from './repo';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('hot leads (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let owner = '', admin = '', agent = '', viewer = '';
  let serial = 0;
  const account = () => pair.a.accountId;
  const worker = <T>(fn: Parameters<typeof withTenant<T>>[1], accountId = account()) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

  const contact = async () => (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha Secret',$3) RETURNING id::text AS id",
    [account(), owner, `9197${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(3, '0')}`]))[0].id;
  const chat = async (contactId?: string, channel: Record<string, string> = {}) => {
    const id = contactId ?? await contact();
    const extra = Object.keys(channel);
    const [{ id: conversationId }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,last_message_at${extra.map((c) => `,${c}`).join('')})
      VALUES($1,$2,$3,now()${extra.map((_, i) => `,$${i + 4}`).join('')}) RETURNING id::text AS id`, [account(), owner, id, ...Object.values(channel)]);
    const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
      VALUES($1,$2,'customer','text','I want to buy two mugs, budget 5000',now()-interval '1 minute') RETURNING id::text AS id`, [account(), conversationId]);
    return { contactId: id, conversationId, messageId };
  };
  type Chat = Awaited<ReturnType<typeof chat>>;
  /** Another chat of the same contact, on another number. */
  const secondChat = async (contactId: string) => chat(contactId, { whatsapp_config_id: (await q<{ id: string }>(
    "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected') RETURNING id::text AS id",
    [account(), owner, `7${Date.now()}${++serial}`]))[0].id });
  const row = (c: Chat, leadScore: number | null): NewAssessment => ({
    accountId: account(), contactId: c.contactId, conversationId: c.conversationId, intent: 'purchase', intentConfidence: 80, leadScore,
    rationale: 'wants to buy', sourceMessageIds: [], source: 'model', model: 'test', promptVersion: 'assess.v1',
    qualification: { asked_price: true, purchase_intent: true, booking_intent: false, timeline_mentioned: false, budget_mentioned: true, decision_maker: false,
      complaint: false, evidence_message_ids: [], sensitive_categories: [], route_to_staff: false, flags: [] },
  });
  /** As the job stores a result. */
  const score = (c: Chat, leadScore: number | null) =>
    worker(async (tx) => { if ((leadScore ?? 0) >= 70) await storeHotLead(tx, row(c, leadScore)); else await replaceAssessment(tx, row(c, leadScore)); });
  const alerts = async (c: Pick<Chat, 'contactId'>) => (await q<{ user_id: string }>("SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND type='hot_lead' AND contact_id=$2",
    [account(), c.contactId])).map((r) => r.user_id).sort();
  const assignee = async (c: Chat) => (await q<{ a: string | null }>('SELECT assigned_agent_id::text AS a FROM conversations WHERE id=$1', [c.conversationId]))[0].a;
  const age = (c: Chat, days: number) => q("UPDATE ai_assessments SET hot_alerted_at=hot_alerted_at-make_interval(days=>$2) WHERE contact_id=$1", [c.contactId, days]);
  const rule = (conditions: RoutingConditions, assign_to: AssignTo, reassign: number | null = null) => createRoutingRule(pair.a.users.admin.context,
    { name: 'Lead', enabled: true, conditions, assign_to, reassign_after_minutes: reassign });
  const to = (user_id: string): AssignTo => ({ mode: 'member', user_id });
  const team = () => [owner, admin, agent].sort();

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v34a-hot' });
    owner = pair.a.users.owner.userId; admin = pair.a.users.admin.userId; agent = pair.a.users.agent.userId; viewer = pair.a.users.viewer.userId;
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('AI_HOT_LEADS_ENABLED', 'true');
    vi.stubEnv('ROUTING_V2_ENABLED', 'true');
    for (const table of ['routing_rules', 'ai_lead_rules', 'notification_preferences', 'member_channel_scopes', 'workspace_inbox_settings']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [account()]);
  });
  afterEach(() => { vi.unstubAllEnvs(); setAiTransportForTests(null); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('the alert', () => {
    it('one on crossing, none on the next hot score, and nothing about the customer in it', async () => {
      const c = await chat();
      await score(c, 60);
      expect(await alerts(c)).toEqual([]);
      await score(c, 75);
      expect(await alerts(c)).toEqual(team());
      expect(await alerts(c)).not.toContain(viewer);
      await score(c, 90);
      expect(await alerts(c)).toHaveLength(3);
      const [note] = await q("SELECT title,body,link,actor_user_id FROM notifications WHERE account_id=$1 AND type='hot_lead' AND contact_id=$2 LIMIT 1", [account(), c.contactId]);
      expect(note).toEqual({ title: 'A lead is hot', body: null, link: `/inbox?c=${c.conversationId}`, actor_user_id: null });
      expect(await q('SELECT 1 FROM notification_email_queue WHERE account_id=$1', [account()])).toEqual([]);
      expect(await q('SELECT 1 FROM notification_push_queue WHERE account_id=$1', [account()])).toEqual([]);
    });

    it('a first score that is hot counts; a result without a score neither alerts nor counts as below', async () => {
      const c = await chat();
      await score(c, null);
      await score(c, 70);
      expect(await alerts(c)).toHaveLength(3);
      await age(c, 8);
      await score(c, null);
      await score(c, 88);
      expect(await alerts(c)).toHaveLength(3);
    });

    it('again after 7 days only when it fell below and rose', async () => {
      const c = await chat();
      await score(c, 80);
      await score(c, 50);
      await score(c, 80);
      expect(await alerts(c)).toHaveLength(3);
      await age(c, 8);
      await score(c, 85);
      expect(await alerts(c)).toHaveLength(3);
      await score(c, 50);
      await score(c, 80);
      expect(await alerts(c)).toHaveLength(6);
    });

    it('two jobs at once give one alert; two chats of one contact give one alert', async () => {
      const c = await chat();
      const second = await secondChat(c.contactId);
      await Promise.all([score(c, 80), score(c, 82), score(second, 90)].map((p) => p.catch((e) => { if (!/ai_assessments_current_key/.test(String(e))) throw e; })));
      await score(second, 90);
      expect(await alerts(c)).toHaveLength(3);
      expect((await q("SELECT count(*)::int AS n FROM ai_assessments WHERE contact_id=$1 AND hot_alerted_at IS NOT NULL", [c.contactId]))[0].n).toBe(1);
    });

    it('with an assignee only that member is told; a member who cannot see the chat is not', async () => {
      const mine = await chat();
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [mine.conversationId, agent]);
      await score(mine, 75);
      expect(await alerts(mine)).toEqual([agent]);
      // An agent limited to other channels, on an unassigned chat.
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [account(), agent]);
      const hidden = await chat();
      await score(hidden, 75);
      expect(await alerts(hidden)).toEqual([owner, admin].sort());
    });

    it('follows each member\'s choices: email and push when asked for, nothing in the app when that is off', async () => {
      await q("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'hot_lead',false,true,true)", [account(), agent]);
      const c = await chat();
      await score(c, 75);
      expect(await alerts(c)).toEqual([owner, admin].sort());
      const link = `/inbox?c=${c.conversationId}`;
      expect(await q('SELECT user_id::text AS user_id,title,body FROM notification_email_queue WHERE account_id=$1 AND event=$2 AND link=$3', [account(), 'hot_lead', link]))
        .toEqual([{ user_id: agent, title: 'A lead is hot', body: null }]);
      expect(await q('SELECT user_id::text AS user_id FROM notification_push_queue WHERE account_id=$1 AND event=$2 AND conversation_id=$3', [account(), 'hot_lead', c.conversationId])).toEqual([{ user_id: agent }]);
      // Nobody has an in-app row for the agent, yet the memory holds.
      await score(c, 40);
      await score(c, 75);
      expect(await alerts(c)).toHaveLength(2);
    });

    it('the memory moves with a merged contact and goes with an erased one; another workspace gets nothing', async () => {
      const keep = await chat(), gone = await chat();
      await score(gone, 80);
      // Two different numbers are never merged.
      await q("UPDATE contacts SET phone='' WHERE id=$1", [gone.contactId]);
      const [{ result }] = await withTenant(pair.a.users.admin.context, (tx) => tx.$queryRaw<{ result: object }[]>`SELECT crm_merge_contacts(${keep.contactId}::uuid, ${gone.contactId}::uuid, true) AS result`, getPrisma());
      expect(result).not.toHaveProperty('error');
      expect((await q('SELECT count(*)::int AS n FROM ai_assessments WHERE contact_id=$1 AND hot_alerted_at IS NOT NULL', [keep.contactId]))[0].n).toBe(1);
      const [left] = await q<{ id: string }>('SELECT id::text AS id FROM conversations WHERE contact_id=$1 LIMIT 1', [keep.contactId]);
      const merged = { ...keep, conversationId: left.id };
      const before = await alerts(keep);
      await score(merged, 50);
      await score(merged, 80);
      expect(await alerts(keep)).toEqual(before);
      await q('DELETE FROM contacts WHERE id=$1', [keep.contactId]);
      expect((await q('SELECT count(*)::int AS n FROM ai_assessments WHERE contact_id=$1', [keep.contactId]))[0].n).toBe(0);
      // A job that finishes after the erasure stores nothing (the job runs again and finds no chat).
      await expect(score(merged, 80)).rejects.toThrow();
      expect((await q("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND type='hot_lead'", [pair.b.accountId]))[0].n).toBe(0);
    });

    it('a chat in Spam alerts nobody and goes to nobody', async () => {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
      await rule({ lead_temperature: 'hot' }, to(agent));
      const c = await chat();
      await q("UPDATE conversations SET spam_at=now() WHERE id=$1", [c.conversationId]);
      await score(c, 90);
      expect(await alerts(c)).toEqual([]);
      expect(await assignee(c)).toBeNull();
    });

    it('a contact blocked since the message alerts nobody and goes to nobody', async () => {
      await rule({ lead_temperature: 'hot' }, to(agent));
      const c = await chat();
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [c.contactId]);
      await score(c, 90);
      expect(await alerts(c)).toEqual([]);
      expect(await assignee(c)).toBeNull();
    });
  });

  it('a lower result waits for a hot one of the same chat without holding its row (no deadlock)', async () => {
    const c = await chat();
    await score(c, 40);
    const client = await fixtureOwnerPool().connect();
    let lower: Promise<unknown> | undefined;
    try {
      // The hot result: it holds the chat and comes to the current row next.
      await client.query('BEGIN');
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await client.query('SELECT 1 FROM conversations WHERE id=$1 FOR UPDATE', [c.conversationId]);
      lower = score(c, 50);
      await vi.waitFor(async () => expect(await q('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).toHaveLength(1), { timeout: 20_000, interval: 100 });
      expect((await client.query('SELECT 1 FROM ai_assessments WHERE conversation_id=$1 AND superseded_at IS NULL FOR UPDATE NOWAIT', [c.conversationId])).rowCount).toBe(1);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
      await lower;
    }
    expect((await q<{ s: number }>('SELECT lead_score AS s FROM ai_assessments WHERE conversation_id=$1 AND superseded_at IS NULL', [c.conversationId]))).toEqual([{ s: 50 }]);
  });

  describe('routing', () => {
    it('an unassigned chat goes to the hot rule\'s member after the crossing, who alone is told, with the reassign check queued', async () => {
      await rule({}, to(admin));
      await rule({ lead_temperature: 'warm' }, to(owner));
      const hot = await rule({ lead_temperature: 'hot', keywords_any: ['mugs'] }, to(agent), 15);
      const c = await chat();
      await score(c, 78);
      expect(await assignee(c)).toBe(agent);
      expect(await alerts(c)).toEqual([agent]);
      const jobs = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='inbox.reassign' AND payload->>'conversationId'=$2", [account(), c.conversationId]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].payload).toMatchObject({ ruleId: hot.id, assignee: agent });
      expect(JSON.stringify(jobs)).not.toMatch(/Asha|mugs|score/);
    });

    it('works for a Messenger chat', async () => {
      const [{ id: page }] = await q<{ id: string }>(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc) VALUES($1,$2,'Page','test-only') RETURNING id::text AS id`,
        [account(), String(Date.now())]);
      await rule({ lead_temperature: 'hot', channel: 'messenger' }, to(agent));
      const c = await chat(undefined, { channel: 'messenger', messenger_page_id: page });
      await score(c, 78);
      expect(await assignee(c)).toBe(agent);
      expect(await alerts(c)).toEqual([agent]);
    });

    it('a campaign that waits for its reply (backlog 71): the message goes to its member before the rules; the score only follows the lead rules and leaves it its turn', async () => {
      vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'true');
      await rule({ lead_temperature: 'hot' }, to(agent));
      const [{ id: campaign }] = await q<{ id: string }>(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,reply_mode,reply_assign_to)
        VALUES($1,$2,'Offer','promo','sent','bots_first',$3) RETURNING id::text AS id`, [account(), owner, JSON.stringify(to(admin))]);
      const replied = async () => {
        const c = await chat();
        await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,replied_at,reply_message_id)
          VALUES($1,$2,$3,'replied',now()-interval '1 hour',now(),$4)`, [account(), campaign, c.contactId, c.messageId]);
        return c;
      };
      const taken = async (c: Chat) => (await q<{ taken: boolean }>('SELECT reply_handled_at IS NOT NULL AS taken FROM broadcast_recipients WHERE contact_id=$1', [c.contactId]))[0].taken;
      const scored = await replied(), written = await replied();
      await score(scored, 78);
      expect([await assignee(scored), await taken(scored)]).toEqual([agent, false]);
      await worker((tx) => replaceAssessment(tx, row(written, 78)));
      await applyInboundLifecycle({ accountId: account(), conversationId: written.conversationId, contactId: written.contactId, messageId: written.messageId, text: 'mugs' });
      expect([await assignee(written), await taken(written)]).toEqual([admin, true]);
    });

    it('an assigned chat, a chat with a bot and a closed chat are left alone', async () => {
      await rule({ lead_temperature: 'hot' }, to(agent));
      const taken = await chat(), bot = await chat(), answered = await chat(), closed = await chat();
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [taken.conversationId, admin]);
      await q("UPDATE conversations SET lifecycle_state='bot' WHERE id=$1", [bot.conversationId]);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,ai_generated) VALUES($1,$2,'bot','text','Hello',true)", [account(), answered.conversationId]);
      await q("UPDATE conversations SET status='closed' WHERE id=$1", [closed.conversationId]);
      for (const c of [taken, bot, answered, closed]) await score(c, 90);
      expect(await assignee(taken)).toBe(admin);
      expect([await assignee(bot), await assignee(answered), await assignee(closed)]).toEqual([null, null, null]);
      expect(await alerts(taken)).toEqual([admin]);
      expect(await alerts(bot)).toEqual(team());
      // Only a crossing runs the step: the next hot score does not.
      await q("UPDATE conversations SET lifecycle_state='requesting' WHERE id=$1", [bot.conversationId]);
      await score(bot, 95);
      expect(await assignee(bot)).toBeNull();
    });

    it('round robin moves one step per chat, and nobody is picked in basic mode', async () => {
      const hot = await rule({ lead_temperature: 'hot' }, { mode: 'round_robin', user_ids: [owner, admin, agent] });
      const got: (string | null)[] = [];
      for (let i = 0; i < 4; i++) { const c = await chat(); await score(c, 90); await score(c, 91); got.push(await assignee(c)); }
      expect(got).toEqual([owner, admin, agent, owner]);
      expect((await q<{ last: string }>('SELECT round_robin_last_user_id::text AS last FROM routing_rules WHERE id=$1', [hot.id]))[0].last).toBe(owner);
      await q("INSERT INTO workspace_inbox_settings(account_id,auto_assign_mode) VALUES($1,'basic')", [account()]);
      await q("INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,'online',now()) ON CONFLICT (account_id,user_id) DO UPDATE SET status='online',last_seen_at=now()", [account(), agent]);
      const c = await chat();
      await score(c, 90);
      expect(await assignee(c)).toBeNull();
    });

    it('at message time a rule reads the newest score of the contact; without one, or with the switch off, it matches nothing', async () => {
      await rule({ lead_temperature: 'hot' }, to(agent));
      await rule({ lead_temperature: 'cold' }, to(owner));
      const inbound = async (c: Chat) => (await applyInboundLifecycle({ accountId: account(), ...c, text: 'hello' })).routedTo;
      const unknown = await chat();
      expect(await inbound(unknown)).toBeNull();
      const first = await chat();
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [first.conversationId, admin]);
      await score(first, 20);
      expect(await inbound(await secondChat(first.contactId))).toBe(owner);
      await score(first, 90);
      const off = await secondChat(first.contactId);
      vi.stubEnv('AI_HOT_LEADS_ENABLED', '1');
      expect(await inbound(off)).toBeNull();
      vi.stubEnv('AI_HOT_LEADS_ENABLED', 'true');
      vi.stubEnv('ROUTING_V2_ENABLED', '');
      expect(await inbound(off)).toBeNull();
      vi.stubEnv('ROUTING_V2_ENABLED', 'true');
      expect(await inbound(off)).toBe(agent);
      // The badge shows no score after a newer result without one.
      await score(first, null);
      expect(await inbound(await secondChat(first.contactId))).toBeNull();
    });

    it('a save that leaves the condition out is refused: only null takes it off, so an older screen cannot make the rule match every chat', async () => {
      const stored = await rule({ lead_temperature: 'hot' }, to(agent));
      const save = (conditions: object) => updateRoutingRule(pair.a.users.admin.context, stored.id,
        parseRoutingRuleInput({ name: 'Edited', enabled: true, conditions, assign_to: to(agent) }, true));
      for (const flag of ['true', '']) {
        vi.stubEnv('AI_HOT_LEADS_ENABLED', flag);
        await expect(save({}), flag).rejects.toMatchObject({ code: 'invalid_conditions' });
        await expect(save({ keywords_any: ['mugs'] }), flag).rejects.toMatchObject({ code: 'invalid_conditions' });
      }
      expect(await q('SELECT name,conditions FROM routing_rules WHERE id=$1', [stored.id])).toEqual([{ name: 'Lead', conditions: { lead_temperature: 'hot' } }]);
      expect(await save({ keywords_any: ['mugs'], lead_temperature: null })).toMatchObject({ conditions: { keywords_any: ['mugs'] } });
      expect(await save({})).toMatchObject({ name: 'Edited', conditions: {} });
    });

    it('a stored rule survives an edit while the switch is off; a new or changed condition is refused', async () => {
      const stored = await rule({ lead_temperature: 'hot', keywords_any: ['mugs'] }, to(agent));
      vi.stubEnv('AI_HOT_LEADS_ENABLED', '');
      const save = (id: string, lead_temperature: string) => updateRoutingRule(pair.a.users.admin.context, id,
        parseRoutingRuleInput({ name: 'Renamed', enabled: false, conditions: { lead_temperature }, assign_to: to(agent) }, true));
      expect(await save(stored.id, 'hot')).toMatchObject({ name: 'Renamed', enabled: false, conditions: { lead_temperature: 'hot' } });
      await expect(save(stored.id, 'cold')).rejects.toMatchObject({ code: 'invalid_conditions' });
      const plain = await rule({}, to(agent));
      await expect(save(plain.id, 'hot')).rejects.toMatchObject({ code: 'invalid_conditions' });
    });
  });

  describe('the job with scoring rules', () => {
    const answer = (extra: object) => setAiTransportForTests({ ...createFakeTransport(), chat: async () =>
      ({ text: JSON.stringify({ intent: 'purchase', confidence: 90, purchase_intent: true, asked_price: true, evidence: 'm1', ...extra }), usage: null }) });
    const stored = async (c: Chat) => (await q<{ lead_score: number; prompt_version: string; qualification: Record<string, unknown>; hot_alerted_at: Date | null }>(
      'SELECT lead_score,prompt_version,qualification,hot_alerted_at FROM ai_assessments WHERE conversation_id=$1 AND superseded_at IS NULL', [c.conversationId]))[0];

    it('crosses with the workspace\'s own points; the longest rules fit the row; off, nothing of it runs', async () => {
      vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
      vi.stubEnv('AI_ENABLED', '');
      // The fixture's own configuration is an inactive one.
      await q("UPDATE ai_configs SET provider='gemini',model='gemini-test',api_key=NULL,is_active=true WHERE account_id=$1", [account()]);
      await q('INSERT INTO ai_workspace_settings(account_id,assessment_enabled) VALUES($1,true) ON CONFLICT (account_id) DO UPDATE SET assessment_enabled=true', [account()]);
      await q("INSERT INTO ai_lead_rules(account_id,position,text,points) SELECT $1,n,$2||n::text,CASE WHEN n=0 THEN 15 ELSE 1 END FROM generate_series(0,4) n", [account(), 'க'.repeat(119)]);
      await rule({ lead_temperature: 'hot' }, to(agent));
      answer({ signals: ['r1', 'r2', 'r3', 'r4', 'r5', 'r99'] });
      const c = await chat();
      const run = () => handleAssessConversationJob(account(), { conversationId: c.conversationId });
      vi.stubEnv('AI_HOT_LEADS_ENABLED', '');
      await run();
      expect((await stored(c)).qualification.flags).toEqual([]);
      // 10 + 25 purchase + 15 price + 10 written today.
      expect(await stored(c)).toMatchObject({ lead_score: 60, prompt_version: 'assess.v1', hot_alerted_at: null });
      vi.stubEnv('AI_HOT_LEADS_ENABLED', 'true');
      await run();
      const now = await stored(c);
      expect(now).toMatchObject({ lead_score: 79, prompt_version: 'assess.v2' });
      expect(now.qualification.rules).toHaveLength(5);
      expect(now.hot_alerted_at).not.toBeNull();
      expect(await assignee(c)).toBe(agent);
      expect(await alerts(c)).toEqual([agent]);
    });
  });

  describe('the rules table', () => {
    const save = (who: 'owner' | 'admin' | 'agent' | 'viewer', texts: string[]) => withTenant(pair.a.users[who].context, (tx) =>
      saveLeadRules(tx, { accountId: account(), userId: pair.a.users[who].userId }, texts.map((text) => ({ text, points: 10, enabled: true }))), getPrisma());
    const read = (context: Parameters<typeof withTenant>[0], accountId = account()) => withTenant(context, async (tx) => (await readLeadRules(tx, accountId)).map((r) => r.text), getPrisma());

    it('admins replace the list, agents read it, viewers and other workspaces see nothing', async () => {
      await save('admin', ['one two', 'three', 'four']);
      await save('owner', ['asks a date', 'three']);
      expect(await read(pair.a.users.agent.context)).toEqual(['asks a date', 'three']);
      expect(await read(pair.a.users.viewer.context)).toEqual([]);
      expect(await read(pair.b.users.owner.context)).toEqual([]);
      expect(await worker((tx) => readLeadRules(tx, account()))).toHaveLength(2);
      await expect(save('agent', ['mine now'])).rejects.toThrow();
      await expect(withTenant(pair.b.users.owner.context, (tx) => saveLeadRules(tx, { accountId: account(), userId: pair.b.users.owner.userId }, [{ text: 'theirs', points: 1, enabled: true }]), getPrisma())).rejects.toThrow();
      await expect(worker((tx) => tx.$executeRaw`UPDATE ai_lead_rules SET points=1`)).rejects.toThrow(/permission denied/);
      const audit = await q<{ metadata: object }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='ai.lead_rules_updated' ORDER BY created_at DESC LIMIT 1", [account()]);
      expect(audit[0].metadata).toEqual({ rules: 2, enabled: 2, points: [10, 10] });
      await save('admin', []);
      expect(await read(pair.a.users.admin.context)).toEqual([]);
    });

    it.each([['ab', 5], ['a'.repeat(121), 5], ['one\ntwo', 5], ['fine text', 0], ['fine text', 21]])('the database refuses %j with %i points', async (text, points) => {
      await expect(q('INSERT INTO ai_lead_rules(account_id,position,text,points) VALUES($1,0,$2,$3)', [account(), text, points])).rejects.toThrow(/check constraint/);
    });
  });

  it('the widened checks take every event on every channel, and still refuse an unknown one', async () => {
    const key = `checks-${randomUUID()}`;
    for (const event of NOTIFICATION_EVENTS) {
      await q('INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,$3,true,true,true)', [account(), agent, event]);
      expect((await worker((tx) => createNotification(tx, { accountId: account(), userIds: [agent], event, title: 'Check', dedupeKey: `${key}:${event}` }))).inApp, event).toEqual([agent]);
    }
    for (const type of ['low_stock', 'payment_exception', 'instagram_account_health', 'payment_received', 'instagram_post_failed'])
      await q("INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,$3,'Check')", [account(), agent, type]);
    await expect(q("INSERT INTO notifications(account_id,user_id,type,title) VALUES($1,$2,'hot_leads','Check')", [account(), agent])).rejects.toThrow(/notifications_type_check/);
    const checks = await q<{ ok: boolean }>("SELECT convalidated AS ok FROM pg_constraint WHERE conname IN ('notifications_type_check','notification_preferences_event_check','notification_email_queue_event_check','notification_push_queue_event_check')");
    expect(checks).toEqual([{ ok: true }, { ok: true }, { ok: true }, { ok: true }]);
  });
});
