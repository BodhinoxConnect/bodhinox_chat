// Links that give their chats to a member or a team (v1.3-k) on PostgreSQL with the constrained roles: who gets the chat,
// once per message, when the routing rules decide instead, the bulk, profile and report reads, and the tenant walls.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as MINE } from '@/app/api/chat-links/mine/route';
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from '@/lib/ai/auto-reply';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { runHandoffReminder } from '@/lib/inbox/handoff-reminder';
import { applyInboundLifecycle } from '@/lib/inbox/lifecycle';
import { createRoutingRule, deleteRoutingRule } from '@/lib/inbox/routing';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { callRoute } from '@/test/tenancy/request-scope';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { attributeChatLink } from './attribute';
import { MAX_LINKS } from './config';
import { assigneeReport, bulkCreateLinks, ChatLinkInputError, createLink, listLinks, myLinks, printRows, updateLink } from './store';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
// As in channel-access-gaps: the first access read of a pick can be stale, as if an admin removed the access right after it.
const race = vi.hoisted(() => ({ stale: null as Set<string> | null }));
vi.mock('@/lib/inbox/channel-access', async (original) => {
  const real = await original<typeof import('@/lib/inbox/channel-access')>();
  return {
    ...real,
    membersWithChannelAccess: async (...args: Parameters<typeof real.membersWithChannelAccess>) => {
      const stale = race.stale;
      race.stale = null;
      return stale ?? real.membersWithChannelAccess(...args);
    },
  };
});

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture, ruleId = '', phone = 0;

const id = (role: FixtureRole, t = a) => t.users[role].userId;
const member = (role: FixtureRole, t = a) => ({ mode: 'member', user_id: id(role, t) });
const asAdmin = <T>(fn: (tx: TenantTransaction) => Promise<T>, t = a) => withTenant(t.users.admin.context, fn);
const asWorker = <T>(fn: (tx: TenantTransaction) => Promise<T>, t = a) => withTenant({ accountId: t.accountId, role: 'owner' }, fn, getWorkerPrisma());
const actor = (t = a) => ({ ...t.users.admin.context, userId: id('admin', t) });
const makeLink = (over: Record<string, unknown>, t = a) =>
  asAdmin((tx) => createLink(tx, actor(t), { name: 'Link', whatsappConfigId: t.whatsappConfigId, ...over }), t);
const makeTeam = async (roles: FixtureRole[], t = a) => {
  const [{ id: teamId }] = await q<{ id: string }>('INSERT INTO teams(account_id,name) VALUES($1,$2) RETURNING id', [t.accountId, `Team ${randomUUID()}`]);
  for (const role of roles) await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3)', [t.accountId, teamId, id(role, t)]);
  return { mode: 'team' as const, team_id: teamId };
};

interface Chat { contactId: string; conversationId: string }
async function chat(t = a, owner: string | null = null): Promise<Chat> {
  const [{ id: contactId }] = await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
    [t.accountId, id('owner', t), `9197${String(Date.now()).slice(-7)}${String(phone++).padStart(3, '0')}`]);
  const [{ id: conversationId }] = await q<{ id: string }>(
    'INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [t.accountId, id('owner', t), contactId, t.whatsappConfigId, owner]);
  return { contactId, conversationId };
}
/** A customer message, attributed to the code when given, as the inbound job does before the lifecycle. */
async function message(c: Chat, code?: string, t = a) {
  const text = code ? `Hi (ref ${code})` : 'Hi';
  const [{ id: messageId }] = await q<{ id: string }>(
    "INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text',$3) RETURNING id", [t.accountId, c.conversationId, text]);
  if (code) await attributeChatLink({ accountId: t.accountId, conversationId: c.conversationId, messageId, text });
  return { accountId: t.accountId, conversationId: c.conversationId, contactId: c.contactId, messageId, text: 'Hi' };
}
const aiReply = (c: Chat) =>
  q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,ai_generated) VALUES($1,$2,'bot','text','auto',true)", [a.accountId, c.conversationId]);
const owner = async (c: Chat) => (await q('SELECT assigned_agent_id, lifecycle_state FROM conversations WHERE id=$1', [c.conversationId]))[0];
const mark = async (messageId: string) =>
  (await q('SELECT assign_handled_at IS NOT NULL AS handled, assigned_user_id FROM chat_link_attributions WHERE message_id=$1', [messageId]))[0];
const turn = async (linkId: string) => (await q<{ last: string | null }>('SELECT round_robin_last_user_id AS last FROM chat_links WHERE id=$1', [linkId]))[0].last;
const UNTOUCHED = { handled: false, assigned_user_id: null };

describe.skipIf(!fixtureDatabaseUrls())('chat links that assign on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'linkassign' }));
    for (const [t, number] of [[a, '919876500001'], [b, '919876500002']] as const)
      await q('UPDATE whatsapp_config SET display_phone_number=$2 WHERE id=$1', [t.whatsappConfigId, number]);
    // Whatever a link does not decide goes to the owner.
    ruleId = (await createRoutingRule(a.users.admin.context, {
      name: 'All', enabled: true, conditions: {}, reassign_after_minutes: null, assign_to: { mode: 'member', user_id: id('owner') },
    })).id;
  }, 120_000);
  beforeEach(() => { vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (a) {
      if (ruleId) await deleteRoutingRule(a.users.admin.context, ruleId);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('gives an unowned chat to the link\'s member before the rules, and leaves every other chat to the rules', async () => {
    const link = await makeLink({ assignTo: member('agent') });
    const c = await chat(), input = await message(c, link.code);
    expect(await applyInboundLifecycle(input)).toMatchObject({ state: 'assigned', routedTo: id('agent'), ruleId: null });
    expect(await owner(c)).toEqual({ assigned_agent_id: id('agent'), lifecycle_state: 'assigned' });
    expect(await mark(input.messageId)).toEqual({ handled: true, assigned_user_id: id('agent') });
    const plain = await makeLink({});
    for (const code of [undefined, plain.code])
      expect(await applyInboundLifecycle(await message(await chat(), code))).toMatchObject({ routedTo: id('owner'), ruleId });
  });

  it('falls through to the rules when the member is full, away or has no access to the number', async () => {
    const link = await makeLink({ assignTo: member('agent') });
    const falls = async () => {
      const input = await message(await chat(), link.code);
      expect(await applyInboundLifecycle(input)).toMatchObject({ routedTo: id('owner'), ruleId });
      expect(await mark(input.messageId)).toEqual(UNTOUCHED);
    };
    const key = [a.accountId, id('agent')];
    await chat(a, id('agent'));
    await q('UPDATE account_memberships SET max_open_conversations=1 WHERE account_id=$1 AND user_id=$2', key);
    await falls();
    await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1 AND user_id=$2', key);
    await q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", key);
    await falls();
    await q('DELETE FROM member_presence WHERE account_id=$1 AND user_id=$2', key);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', key);
    await falls();
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', key);
    expect(await applyInboundLifecycle(await message(await chat(), link.code))).toMatchObject({ routedTo: id('agent') });
  });

  it('keeps an owner and lets a bot go first, unless the link is set to always', async () => {
    const polite = await makeLink({ assignTo: member('agent') }), always = await makeLink({ assignTo: member('agent'), assignMode: 'always' });
    const owned = await chat(a, id('admin'));
    const kept = await message(owned, polite.code);
    expect(await applyInboundLifecycle(kept)).toMatchObject({ state: 'assigned', routedTo: null });
    expect(await mark(kept.messageId)).toEqual(UNTOUCHED);
    expect((await owner(owned)).assigned_agent_id).toBe(id('admin'));
    expect(await applyInboundLifecycle(await message(owned, always.code))).toMatchObject({ state: 'assigned', routedTo: id('agent') });
    expect((await owner(owned)).assigned_agent_id).toBe(id('agent'));
    // Only on its own message: an admin's later change stays.
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [owned.conversationId, id('admin')]);
    expect(await applyInboundLifecycle(await message(owned))).toMatchObject({ routedTo: null });
    expect((await owner(owned)).assigned_agent_id).toBe(id('admin'));

    const botChat = await chat(), taken = await message(botChat, always.code);
    await aiReply(botChat);
    expect(await applyInboundLifecycle(taken)).toMatchObject({ state: 'assigned', routedTo: id('agent') });
    expect(await owner(botChat)).toEqual({ assigned_agent_id: id('agent'), lifecycle_state: 'assigned' });
  });

  it('makes the link\'s member the contact owner in both modes, once (v3.0-d)', async () => {
    vi.stubEnv('CONTACT_OWNER_AUTO_ENABLED', 'true');
    await q(`INSERT INTO workspace_inbox_settings(account_id,auto_contact_owner) VALUES($1,true)
      ON CONFLICT (account_id) DO UPDATE SET auto_contact_owner=true`, [a.accountId]);
    try {
      for (const assignMode of ['if_unassigned', 'always']) {
        const link = await makeLink({ assignTo: member('agent'), assignMode }), c = await chat();
        expect(await applyInboundLifecycle(await message(c, link.code))).toMatchObject({ routedTo: id('agent') });
        expect(await q('SELECT owner_id FROM contacts WHERE id=$1', [c.contactId])).toEqual([{ owner_id: id('agent') }]);
      }
    } finally {
      await q('UPDATE workspace_inbox_settings SET auto_contact_owner=false WHERE account_id=$1', [a.accountId]);
    }
  });

  it('assigns when the bot hands over within 24 hours, not later', async () => {
    const link = await makeLink({ assignTo: member('agent') });
    for (const [hours, expected] of [[23, id('agent')], [25, id('owner')]] as const) {
      const c = await chat(), first = await message(c, link.code);
      await aiReply(c);
      expect(await applyInboundLifecycle(first)).toMatchObject({ state: 'bot', routedTo: null });
      expect(await mark(first.messageId)).toEqual(UNTOUCHED);
      await q('UPDATE chat_link_attributions SET created_at=now()-make_interval(hours => $2::int) WHERE message_id=$1', [first.messageId, hours]);
      expect(await applyInboundLifecycle(await message(c))).toMatchObject({ state: 'assigned', routedTo: expected });
    }
  });

  describe('with a real AI reply, which waits in its own job', () => {
    const meta = vi.fn();
    beforeAll(async () => {
      await q('UPDATE whatsapp_config SET access_token=$2, status=$3 WHERE id=$1', [a.whatsappConfigId, encrypt('test-only-token'), 'connected']);
      await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
        SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
        ON CONFLICT(account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, plan_version_id=EXCLUDED.plan_version_id`, [a.accountId]);
      await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
      await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,created_by)
        VALUES($1,'gemini','gemini-test','Answer about the shop.',true,true,false,$2)`, [a.accountId, id('owner')]);
      await q(`INSERT INTO ai_agents(account_id,name,role,instructions,channels,enabled,created_by)
        VALUES($1,'Ana','general','Answer about the shop.',ARRAY['whatsapp'],true,$2)`, [a.accountId, id('owner')]);
    });
    beforeEach(() => {
      vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
      setAiTransportForTests(createFakeTransport());
      resetFakeCalls();
      meta.mockReset().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', meta);
    });
    afterEach(() => { vi.unstubAllGlobals(); setAiTransportForTests(null); });
    afterAll(async () => {
      for (const table of ['ai_configs', 'ai_agents', 'outbound_intents']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [a.accountId]);
    });

    /** A customer text through the real inbound job. `finish` runs the AI job it queued, twice as after a lost lease. */
    async function say(c: Chat, words: string, code?: string) {
      const contentText = code ? `${words} (ref ${code})` : words, metaMessageId = `wamid.${randomUUID()}`;
      const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
        VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [a.accountId, c.conversationId, contentText, metaMessageId]);
      const inJob = <T>(work: () => Promise<T>) => withJobScope({ accountId: a.accountId, role: 'owner' }, work);
      await inJob(() => processInboundActions({ kind: 'message', accountId: a.accountId, userId: id('owner'), conversationId: c.conversationId, contactId: c.contactId,
        messageId, metaMessageId, interactiveReplyId: null, contentType: 'text', contentText, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false }));
      const jobs = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'messageId'=$3",
        [a.accountId, AI_AUTO_REPLY_BURST_JOB, messageId]);
      const finish = async () => {
        for (const { payload } of jobs) for (let run = 0; run < 2; run++) await inJob(() => handleAutoReplyBurstJob(a.accountId, payload));
      };
      return { messageId, waits: jobs.length === 1, finish };
    }
    const nobody = (state: string) => ({ assigned_agent_id: null, lifecycle_state: state });
    const given = (role: FixtureRole) => ({ assigned_agent_id: id(role), lifecycle_state: 'assigned' });

    it('the AI answers first, and its hand-off gives the chat to the link at once', async () => {
      const link = await makeLink({ assignTo: member('agent') }), c = await chat();
      const first = await say(c, 'When do you open?', link.code);
      expect(first.waits).toBe(true);
      expect(await owner(c)).toEqual(nobody('requesting'));
      await first.finish();
      expect(meta).toHaveBeenCalled();
      expect(await owner(c)).toEqual(nobody('bot'));
      expect(await mark(first.messageId)).toEqual(UNTOUCHED);
      // The next message carries no code: the link still waits for the AI.
      const second = await say(c, 'Can I talk to someone? [[fake:handoff]]');
      expect(await owner(c)).toEqual(nobody('requesting'));
      await second.finish();
      expect(await owner(c)).toEqual(given('agent'));
      expect(await mark(first.messageId)).toEqual({ handled: true, assigned_user_id: id('agent') });
    });

    it('a failed AI reply also ends in the link, and a newer message keeps an older job from assigning', async () => {
      const team = await makeLink({ assignTo: await makeTeam(['admin', 'agent']) }), order = [id('admin'), id('agent')].sort();
      const failed = await chat();
      await (await say(failed, 'Hello [[fake:timeout]]', team.code)).finish();
      expect((await owner(failed)).assigned_agent_id).toBe(order[0]);
      expect(await turn(team.id)).toBe(order[0]);
      const burst = await chat(), one = await say(burst, 'Hi', team.code), two = await say(burst, 'when do you open?');
      await one.finish();
      expect(await owner(burst)).toEqual(nobody('requesting'));
      await two.finish();
      expect(await owner(burst)).toEqual(nobody('bot'));
      expect(await turn(team.id)).toBe(order[0]);
    });

    it('an AI answer with an unclear result goes to the link, and is not sent again', async () => {
      const link = await makeLink({ assignTo: member('agent') }), c = await chat();
      const first = await say(c, 'When do you open?', link.code);
      // The worker stopped in the middle of the AI's turn: its checkpoint stays open.
      await q("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'ai_reply_burst')", [a.accountId, first.messageId]);
      for (let run = 0; run < 2; run++) {
        await expect(first.finish()).rejects.toMatchObject({ name: 'UncertainDispatchError' });
        expect(await owner(c)).toEqual(given('agent'));
      }
      expect(meta).not.toHaveBeenCalled();
    });

    describe("while new chats go to the contact's owner (A03)", () => {
      const routeToOwner = (on: boolean) => q(`INSERT INTO workspace_inbox_settings(account_id,route_to_contact_owner,auto_assign_mode) VALUES($1,$2,'rules')
        ON CONFLICT (account_id) DO UPDATE SET route_to_contact_owner=EXCLUDED.route_to_contact_owner,auto_assign_mode=EXCLUDED.auto_assign_mode`, [a.accountId, on]);
      beforeEach(async () => { vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true'); await routeToOwner(true); });
      afterEach(() => routeToOwner(false));
      const ownedChat = async () => {
        const c = await chat();
        await q('UPDATE contacts SET owner_id=$2 WHERE id=$1', [c.contactId, id('agent')]);
        return c;
      };
      const alerts = async (c: Chat) => (await q<{ n: number }>("SELECT count(*)::int AS n FROM notifications WHERE conversation_id=$1 AND type='handoff_unassigned'", [c.conversationId]))[0].n;
      const handoffJobs = (c: Chat) => q<{ payload: Record<string, unknown>; wait: number }>(`SELECT payload, extract(epoch FROM run_at - created_at)::float AS wait FROM jobs
        WHERE tenant_id=$1 AND type='inbox.handoff_reminder' AND payload->>'conversationId'=$2 ORDER BY run_at`, [a.accountId, c.conversationId]);

      it('an AI hand-off gives the chat to the owner without telling the team that nobody has it', async () => {
        const c = await ownedChat(), asked = await say(c, 'Hello [[fake:handoff]]');
        expect(await owner(c)).toEqual(nobody('requesting'));
        await asked.finish();
        expect(await owner(c)).toEqual(given('agent'));
        const waiting = await handoffJobs(c);
        expect(waiting).toEqual([{ payload: expect.objectContaining({ alert: true, contactId: c.contactId }), wait: expect.closeTo(30, 0) }]);
        expect(await runHandoffReminder(a.accountId, waiting[0].payload)).toBe('skipped');
        expect(await alerts(c)).toBe(0);
      });

      it('the team is still told, once, when neither the owner nor a rule takes the chat', async () => {
        const c = await ownedChat();
        await q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", [a.accountId, id('agent')]);
        await q('UPDATE routing_rules SET enabled=false WHERE id=$1', [ruleId]);
        try {
          await (await say(c, 'Hello [[fake:handoff]]')).finish();
          expect(await owner(c)).toEqual(nobody('requesting'));
          expect(await alerts(c)).toBe(0);
          const [{ payload }] = await handoffJobs(c);
          // Not for a chat closed in between.
          await q("UPDATE conversations SET status='closed' WHERE id=$1", [c.conversationId]);
          expect(await runHandoffReminder(a.accountId, payload)).toBe('skipped');
          await q("UPDATE conversations SET status='open' WHERE id=$1", [c.conversationId]);
          await q('UPDATE conversations SET ai_handoff_at=$2, bot_paused=true, ai_autoreply_disabled=true WHERE id=$1', [c.conversationId, payload.handoffAt]);
          expect(await runHandoffReminder(a.accountId, payload)).toBe('alerted');
          const told = await alerts(c);
          expect(told).toBeGreaterThan(0);
          expect(await runHandoffReminder(a.accountId, payload)).toBe('alerted');
          expect(await alerts(c)).toBe(told);
        } finally {
          await q('UPDATE routing_rules SET enabled=true WHERE id=$1', [ruleId]);
          await q('DELETE FROM member_presence WHERE account_id=$1', [a.accountId]);
        }
      });

      const jobOf = async (messageId: string) => (await q<Job>('SELECT * FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>\'messageId\'=$3', [a.accountId, AI_AUTO_REPLY_BURST_JOB, messageId]))[0];
      /** Fails past the check of the job itself, at the AI's own step, before anything is claimed or sent. */
      const failing = (job: Job, attempts: number) => { let checks = 0; return handleJob({ ...job, attempts }, () => { if (checks++) throw new Error('database down'); }); };

      it('an AI job that fails on every attempt gives the chat to the owner on the last one, and nothing is sent', async () => {
        const c = await ownedChat(), { messageId } = await say(c, 'When do you open?');
        const job = await jobOf(messageId), attempt = (attempts: number) => failing(job, attempts);
        for (let attempts = 1; attempts <= job.max_attempts; attempts++) {
          expect(await owner(c), `before attempt ${attempts}`).toEqual(nobody('requesting'));
          await expect(attempt(attempts)).rejects.toThrow('database down');
        }
        expect(await owner(c)).toEqual(given('agent'));
        // Run again by hand from the review page: a person has the chat, so the AI stays silent.
        await handleJob({ ...job, attempts: 1 });
        expect(await owner(c)).toEqual(given('agent'));
        expect(meta).not.toHaveBeenCalled();
      });

      it('nobody gets the chat on the last attempt when the AI answered in an earlier one', async () => {
        const c = await ownedChat(), { messageId } = await say(c, 'When do you open?'), job = await jobOf(messageId);
        await handleJob({ ...job, attempts: 1 });
        expect(meta).toHaveBeenCalled();
        // As if the step after the answer had failed.
        await q("UPDATE conversations SET lifecycle_state='requesting' WHERE id=$1", [c.conversationId]);
        await expect(failing(job, job.max_attempts)).rejects.toThrow('database down');
        expect(await owner(c)).toEqual(nobody('requesting'));
      });

      it('nor when an earlier attempt left the answer to a retry; an AI that stood down does give it away', async () => {
        for (const [reason, after] of [['rate_limited_retry', nobody('requesting')], ['no_agent', given('agent')]] as const) {
          const c = await ownedChat(), { messageId } = await say(c, 'When do you open?'), job = await jobOf(messageId);
          await q("INSERT INTO inbound_action_steps(account_id,message_id,stage,status,context) VALUES($1,$2,'ai_reply_burst','completed',$3)",
            [a.accountId, messageId, JSON.stringify({ result: { outcome: 'skipped', reason } })]);
          await expect(failing(job, job.max_attempts)).rejects.toThrow('database down');
          expect(await owner(c), reason).toEqual(after);
        }
      });

      it('with the switch off the last attempt gives the chat of a tracked link to nobody, as before', async () => {
        vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
        const link = await makeLink({ assignTo: member('agent') });
        const c = await chat(), { messageId } = await say(c, 'When do you open?', link.code), job = await jobOf(messageId);
        await expect(failing(job, job.max_attempts)).rejects.toThrow('database down');
        expect(await owner(c)).toEqual(nobody('requesting'));
      });
    });

    it('a STOP or START while the AI waits does not count as a newer message', async () => {
      vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
      await q(`INSERT INTO consent_settings(account_id,opt_out_keywords) VALUES($1,ARRAY['no more'])
        ON CONFLICT(account_id) DO UPDATE SET opt_out_keywords=EXCLUDED.opt_out_keywords`, [a.accountId]);
      const link = await makeLink({ assignTo: member('agent') });
      for (const words of [['STOP'], ['start'], ['No more'], ['STOP', 'START']]) {
        const c = await chat(), first = await say(c, 'Hello [[fake:handoff]]', link.code);
        for (const word of words) await say(c, word);
        expect(await owner(c)).toEqual(nobody('requesting'));
        await first.finish();
        expect(await owner(c), words.join()).toEqual(given('agent'));
      }
      // Template "Stop" taps count as well; a button of our own that says so, or any other text, does not.
      for (const [parent, type, expected] of [['template', 'interactive', given('agent')], ['interactive', 'interactive', nobody('requesting')]] as const) {
        const c = await chat(), first = await say(c, 'Hello [[fake:handoff]]', link.code);
        const [sent] = await q<{ id: string }>("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'bot',$3,'Offer') RETURNING id",
          [a.accountId, c.conversationId, parent]);
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,interactive_reply_id,reply_to_message_id)
          VALUES($1,$2,'customer',$3,'Stop','Stop',$4)`, [a.accountId, c.conversationId, type, sent.id]);
        await first.finish();
        expect(await owner(c), parent).toEqual(expected);
      }
      const c = await chat(), first = await say(c, 'Hello [[fake:handoff]]', link.code);
      await say(c, 'STOP');
      await say(c, 'one more question');
      await first.finish();
      expect(await owner(c)).toEqual(nobody('requesting'));
    });

    it('a chat moved to Spam while the AI waits is given to nobody', async () => {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
      const link = await makeLink({ assignTo: member('agent') }), c = await chat();
      const first = await say(c, 'When do you open?', link.code);
      await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id=$1", [c.conversationId]);
      await first.finish();
      expect(meta).not.toHaveBeenCalled();
      expect(await owner(c)).toEqual(nobody('requesting'));
      expect(await mark(first.messageId)).toEqual(UNTOUCHED);
    });

    it('the rules, with the customer\'s words, decide after the AI when the link\'s person is away', async () => {
      const link = await makeLink({ assignTo: member('agent') }), c = await chat();
      const words = await createRoutingRule(a.users.admin.context, {
        name: 'Words', enabled: true, conditions: { keywords_any: ['wholesale'] }, reassign_after_minutes: null, assign_to: { mode: 'member', user_id: id('admin') },
      });
      await q('UPDATE routing_rules SET position=100 WHERE id=$1', [ruleId]); // The catch-all goes last.
      await q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", [a.accountId, id('agent')]);
      try {
        const asked = await say(c, 'wholesale prices [[fake:handoff]]', link.code);
        expect(await owner(c)).toEqual(nobody('requesting'));
        await asked.finish();
        expect(await owner(c)).toEqual(given('admin'));
        expect(await mark(asked.messageId)).toEqual(UNTOUCHED);

        // A voice note counts by its spoken words, only with the switch of v1.5-b on.
        const spoken = await chat();
        await say(spoken, 'hello', link.code);
        const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,message_id)
          VALUES($1,$2,'customer','audio',$3) RETURNING id`, [a.accountId, spoken.conversationId, `wamid.${randomUUID()}`]);
        await q("INSERT INTO message_transcripts(account_id,message_id,status,text) VALUES($1,$2,'ready','Your wholesale prices, please.')", [a.accountId, messageId]);
        const ended = () => applyInboundLifecycle({ accountId: a.accountId, ...spoken, messageId, text: '', aiTurn: 'ended' });
        vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true');
        expect(await ended()).toMatchObject({ routedTo: id('admin'), ruleId: words.id });
        await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [spoken.conversationId]);
        vi.stubEnv('AI_VOICE_REPLIES_ENABLED', '');
        expect(await ended()).toMatchObject({ ruleId });

        // A voice note written out late leaves the chat to a newer message that waits for its answer, not to a newer STOP.
        for (const [type, text, kept] of [['audio', null, true], ['text', 'Are you open?', true], ['text', 'STOP', false]] as const) {
          const late = await chat();
          await say(late, 'hello', link.code);
          const add = async (contentType: string, contentText: string | null) => (await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,
            sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer',$3,$4,$5) RETURNING id`,
          [a.accountId, late.conversationId, contentType, contentText, `wamid.${randomUUID()}`]))[0].id;
          const voice = await add('audio', null);
          await add(type, text);
          const routed = await applyInboundLifecycle({ accountId: a.accountId, ...late, messageId: voice, text: '', aiTurn: 'superseded' });
          if (kept) expect(routed, type).toMatchObject({ state: 'requesting', routedTo: null });
          else expect(routed.routedTo, type).not.toBeNull();
        }
      } finally {
        await q('DELETE FROM member_presence WHERE account_id=$1 AND user_id=$2', [a.accountId, id('agent')]);
        await deleteRoutingRule(a.users.admin.context, words.id);
      }
    });

    it('chats without such a link, an always link and the switch off are routed at once, as before', async () => {
      const always = await makeLink({ assignTo: member('agent'), assignMode: 'always' }), polite = await makeLink({ assignTo: member('agent') });
      const plain = await chat(), taken = await chat(), off = await chat();
      await (await say(plain, 'Hi')).finish();
      expect(await owner(plain)).toEqual(given('owner'));
      await (await say(taken, 'Hi', always.code)).finish();
      expect(await owner(taken)).toEqual(given('agent'));
      vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
      await (await say(off, 'Hi', polite.code)).finish();
      expect(await owner(off)).toEqual(given('owner'));
      expect(fakeCalls()).toHaveLength(0);
    });
  });

  it('[DUR] a team takes turns, and a repeated job neither assigns twice nor moves the turn', async () => {
    for (const assignMode of ['if_unassigned', 'always']) {
      const link = await makeLink({ assignTo: await makeTeam(['admin', 'agent']), assignMode });
      const order = [id('admin'), id('agent')].sort();
      const first = await message(await chat(), link.code);
      expect((await applyInboundLifecycle(first)).routedTo).toBe(order[0]);
      expect(await applyInboundLifecycle(first)).toMatchObject({ state: 'assigned', routedTo: null });
      expect(await turn(link.id)).toBe(order[0]);
      expect((await applyInboundLifecycle(await message(await chat(), link.code))).routedTo).toBe(order[1]);
      const inputs = [await message(await chat(), link.code), await message(await chat(), link.code)];
      const both = await Promise.all(inputs.map((input) => applyInboundLifecycle(input)));
      expect(both.map((r) => r.routedTo).sort()).toEqual(order);
    }
  });

  it('never assigns from an archived link, a deleted team or a member who left or became a viewer', async () => {
    const archived = await makeLink({ assignTo: member('agent'), assignMode: 'always' });
    await asAdmin((tx) => updateLink(tx, actor(), archived.id, { archived: true }));
    const team = await makeTeam(['agent']);
    const teamLink = await makeLink({ assignTo: team });
    await q('DELETE FROM teams WHERE id=$1', [team.team_id]);
    const viewer = await makeLink({}), gone = await makeLink({});
    await q('UPDATE chat_links SET assign_to=$2 WHERE id=$1', [viewer.id, member('viewer')]);
    await q('UPDATE chat_links SET assign_to=$2 WHERE id=$1', [gone.id, { mode: 'member', user_id: randomUUID() }]);
    for (const link of [archived, teamLink, viewer, gone])
      expect(await applyInboundLifecycle(await message(await chat(), link.code))).toMatchObject({ routedTo: id('owner'), ruleId });
    const listed = await asAdmin((tx) => listLinks(tx, a.accountId));
    const shown = (linkId: string) => { const l = listed.find((row) => row.id === linkId)!; return [l.assignee_label, l.assignee_ok]; };
    expect(shown(archived.id)).toEqual([expect.stringContaining('agent'), true]);
    expect(shown(teamLink.id)).toEqual([null, false]);
    expect(shown(viewer.id)).toEqual([expect.stringContaining('viewer'), false]);
    expect(shown(gone.id)).toEqual([null, false]);
    // A link whose person can no longer have chats can still be renamed: the form sends the unchanged choice back.
    expect(await asAdmin((tx) => updateLink(tx, actor(), viewer.id, { name: 'Renamed', assignTo: member('viewer') })))
      .toMatchObject({ name: 'Renamed', assign_to: member('viewer') });
  });

  it('gives a chat marked as spam while the bots ran to nobody, by link or by rule; with the switch off nothing changes', async () => {
    const links = [await makeLink({ assignTo: member('agent') }), await makeLink({ assignTo: member('agent'), assignMode: 'always' }), await makeLink({})];
    for (const on of [true, false]) {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', on ? 'true' : '');
      for (const [i, link] of links.entries()) {
        const c = await chat(), input = await message(c, link.code);
        await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id=$1", [c.conversationId]);
        expect(await applyInboundLifecycle(input)).toMatchObject(on ? { routedTo: null, ruleId: null } : { routedTo: i < 2 ? id('agent') : id('owner') });
        expect((await owner(c)).assigned_agent_id).toBe(on ? null : i < 2 ? id('agent') : id('owner'));
      }
    }
  });

  it('assigns even when automatic assignment is off', async () => {
    const link = await makeLink({ assignTo: member('agent') });
    await q("INSERT INTO workspace_inbox_settings(account_id,auto_assign_mode) VALUES($1,'off') ON CONFLICT (account_id) DO UPDATE SET auto_assign_mode='off'", [a.accountId]);
    expect(await applyInboundLifecycle(await message(await chat(), link.code))).toMatchObject({ routedTo: id('agent') });
    expect(await applyInboundLifecycle(await message(await chat()))).toMatchObject({ state: 'requesting', routedTo: null });
    await q("UPDATE workspace_inbox_settings SET auto_assign_mode='rules' WHERE account_id=$1", [a.accountId]);
  });

  it('[DUR] a refused assignment undoes the mark and the turn, and the chat goes on without the link', async () => {
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, id('agent')]);
    for (const assignMode of ['if_unassigned', 'always']) {
      const link = await makeLink({ assignTo: await makeTeam(['agent']), assignMode });
      const input = await message(await chat(), link.code);
      race.stale = new Set([id('agent')]);
      expect(await applyInboundLifecycle(input)).toMatchObject({ routedTo: id('owner'), ruleId });
      expect(race.stale).toBeNull();
      expect(await mark(input.messageId)).toEqual(UNTOUCHED);
      expect(await turn(link.id)).toBeNull();
    }
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [a.accountId, id('agent')]);
  });

  it('changes nothing while the switch is off', async () => {
    const link = await makeLink({ assignTo: member('agent'), assignMode: 'always' });
    const input = await message(await chat(), link.code);
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    expect(await applyInboundLifecycle(input)).toMatchObject({ routedTo: id('owner'), ruleId });
    expect(await mark(input.messageId)).toEqual(UNTOUCHED);
  });

  it('[TEN-01] refuses people and teams of another workspace, and never assigns to them', async () => {
    const mine = await makeLink({}), theirTeam = await makeTeam(['agent'], b);
    for (const [assignTo, code] of [[member('agent', b), 'member_not_found'], [member('viewer'), 'member_not_found'], [theirTeam, 'team_not_found']] as const) {
      await expect(makeLink({ assignTo })).rejects.toMatchObject({ code });
      await expect(asAdmin((tx) => updateLink(tx, actor(), mine.id, { assignTo }))).rejects.toMatchObject({ code });
    }
    for (const assignTo of [{ mode: 'round_robin', user_ids: [id('agent')] }, { mode: 'member' }, { ...member('agent'), extra: 1 }, 'x'])
      await expect(makeLink({ assignTo })).rejects.toMatchObject({ code: 'invalid' });
    // Even if such a row existed, it gives nothing to anyone: B's link names A's agent.
    const theirs = await makeLink({}, b);
    await q('UPDATE chat_links SET assign_to=$2 WHERE id=$1', [theirs.id, member('agent')]);
    const c = await chat(b);
    expect(await applyInboundLifecycle(await message(c, theirs.code, b))).toMatchObject({ state: 'requesting', routedTo: null });
    expect((await owner(c)).assigned_agent_id).toBeNull();
    expect(await applyInboundLifecycle(await message(await chat(), theirs.code))).toMatchObject({ routedTo: id('owner'), ruleId });
  });

  it('[TEN-01] only admins choose who gets the chats, and only the worker moves the turn and the mark', async () => {
    const link = await makeLink({ assignTo: member('agent') }), theirs = await makeLink({}, b);
    const input = await message(await chat(), link.code);
    expect(await withTenant(a.users.agent.context, (tx) => tx.$executeRaw`UPDATE chat_links SET assign_to=NULL WHERE id=${link.id}::uuid`)).toBe(0);
    await expect(asAdmin((tx) => tx.$executeRaw`UPDATE chat_links SET round_robin_last_user_id=NULL WHERE id=${link.id}::uuid`)).rejects.toThrow(/permission denied/i);
    await expect(asAdmin((tx) => tx.$executeRaw`UPDATE chat_link_attributions SET assign_handled_at=now() WHERE message_id=${input.messageId}::uuid`)).rejects.toThrow(/permission denied/i);
    await expect(asAdmin((tx) => tx.$executeRaw`UPDATE chat_link_attributions SET assigned_user_id=NULL WHERE message_id=${input.messageId}::uuid`)).rejects.toThrow(/permission denied/i);
    await expect(asWorker((tx) => tx.$executeRaw`UPDATE chat_links SET assign_to=NULL WHERE id=${link.id}::uuid`)).rejects.toThrow(/permission denied/i);
    expect(await asWorker((tx) => tx.$executeRaw`UPDATE chat_links SET round_robin_last_user_id=NULL WHERE id=${theirs.id}::uuid`)).toBe(0);
    for (const bad of ['{}', '[]', '{"mode":"member"}', '{"mode":"round_robin","user_ids":[]}'])
      await expect(asAdmin((tx) => tx.$executeRaw`UPDATE chat_links SET assign_to=${bad}::jsonb WHERE id=${link.id}::uuid`), bad).rejects.toThrow(/chat_links_assign_to_check/);
  });

  it('[TEN-01] Profile lists only the caller\'s own links in their own workspace that still open', async () => {
    await q('UPDATE chat_links SET archived_at=now() WHERE account_id=$1', [a.accountId]);
    const mine = await makeLink({ name: 'Mine', assignTo: member('agent') });
    await makeLink({ assignTo: member('admin') });
    await makeLink({ assignTo: await makeTeam(['agent']) });
    const archived = await makeLink({ assignTo: member('agent') });
    await asAdmin((tx) => updateLink(tx, actor(), archived.id, { archived: true }));
    const noNumber = await makeLink({ assignTo: member('agent') });
    await q('UPDATE chat_links SET whatsapp_config_id=NULL WHERE id=$1', [noNumber.id]);
    const get = async (role: FixtureRole, t = a) =>
      callRoute(MINE, await signedRequest(t.users[role], 'GET', 'https://crm.tenancy.test/api/chat-links/mine'), {});
    const { links } = await (await get('agent')).json();
    expect(links).toEqual([{ id: mine.id, name: 'Mine', url: expect.stringMatching(new RegExp(`/c/${mine.code}$`)) }]);
    expect((await get('viewer')).status).toBe(403);
    expect((await (await get('agent', b)).json()).links).toEqual([]);
    expect(await withTenant(b.users.admin.context, (tx) => myLinks(tx, a.accountId, id('agent')))).toEqual([]);
    const printed = await asAdmin((tx) => printRows(tx, a.accountId));
    expect(printed).toHaveLength(3);
    expect(printed.map((row) => row.id)).not.toContain(noNumber.id);
  });

  it('makes one link for each teammate and team, once, and none at all without room', async () => {
    await q('UPDATE chat_links SET archived_at=now() WHERE account_id=$1', [b.accountId]);
    await makeLink({ assignTo: member('agent', b) }, b);
    await q('UPDATE profiles SET full_name=$2 WHERE user_id=$1', [id('owner', b), '😀'.repeat(60)]);
    const bulk = (over: Record<string, unknown> = {}) =>
      asAdmin((tx) => bulkCreateLinks(tx, actor(b), { target: 'members', whatsappConfigId: b.whatsappConfigId, ...over }), b);
    const twice = await Promise.all([bulk({ prefill: 'Hi', assignMode: 'always' }), bulk({ prefill: 'Hi', assignMode: 'always' })]);
    expect(twice.map((r) => r.created).sort()).toEqual([0, 2]);
    expect(await bulk()).toEqual({ created: 0, skipped: 3 });
    const made = await q<{ who: string }>(`SELECT assign_to->>'user_id' AS who, name, assign_mode FROM chat_links
      WHERE account_id=$1 AND archived_at IS NULL AND prefill='Hi'`, [b.accountId]);
    // A link whose number is gone opens nothing, so its person gets a new one.
    await q("UPDATE chat_links SET whatsapp_config_id=NULL WHERE account_id=$1 AND assign_to->>'user_id'=$2", [b.accountId, id('agent', b)]);
    expect(await bulk()).toEqual({ created: 1, skipped: 2 });
    expect(made.map((row) => row.who).sort()).toEqual([id('owner', b), id('admin', b)].sort());
    expect(made.find((row) => row.who === id('owner', b))).toMatchObject({ name: '😀'.repeat(40), assign_mode: 'always' });
    expect(await q("SELECT 1 FROM audit_logs l JOIN chat_links c ON c.id::text=l.resource_id WHERE l.action='chat_link.created' AND c.account_id=$1 AND c.prefill='Hi'", [b.accountId])).toHaveLength(2);

    const teams = (await q('SELECT 1 FROM teams WHERE account_id=$1', [b.accountId])).length;
    const extra = await makeTeam([], b);
    expect(await bulk({ target: 'teams' })).toEqual({ created: teams + 1, skipped: 0 });
    expect(await q("SELECT 1 FROM chat_links WHERE assign_to->>'team_id'=$1", [extra.team_id])).toHaveLength(1);

    for (const body of [{ target: 'all' }, { whatsappConfigId: 'x' }, { prefill: '(ref ABC2345)' }, { tagId: null }])
      await expect(bulk(body)).rejects.toMatchObject({ code: 'invalid' });
    await expect(bulk({ whatsappConfigId: a.whatsappConfigId })).rejects.toMatchObject({ code: 'number_not_found' });

    await q('UPDATE chat_links SET archived_at=now() WHERE account_id=$1', [b.accountId]);
    await q(`INSERT INTO chat_links(account_id,code,name) SELECT $1, 'E' || translate(lpad(g::text,6,'0'),'01','XY'), 'fill' FROM generate_series(1,$2::int) g`, [b.accountId, MAX_LINKS - 2]);
    await expect(bulk()).rejects.toEqual(new ChatLinkInputError('link_limit'));
    expect(await q("SELECT 1 FROM chat_links WHERE account_id=$1 AND archived_at IS NULL AND name<>'fill'", [b.accountId])).toEqual([]);
  });

  it('[TEN-01] reports clicks and chats per person and team, of this workspace only', async () => {
    await q('DELETE FROM chat_links WHERE account_id=$1', [a.accountId]);
    const team = await makeTeam(['agent']);
    const one = await makeLink({ assignTo: member('agent') }), two = await makeLink({ assignTo: member('agent') });
    const teamLink = await makeLink({ assignTo: team }), plain = await makeLink({});
    for (const [link, clicks] of [[one, 2], [two, 1], [plain, 1]] as const)
      await q("INSERT INTO chat_link_clicks(account_id,link_id,device) SELECT $1,$2,'mobile' FROM generate_series(1,$3::int)", [a.accountId, link.id, clicks]);
    await q("INSERT INTO chat_link_clicks(account_id,link_id,device,clicked_at) VALUES($1,$2,'mobile',now()-interval '91 days')", [a.accountId, one.id]);
    const c = await chat();
    await applyInboundLifecycle(await message(c, one.code));
    await applyInboundLifecycle(await message(c, two.code));
    await applyInboundLifecycle(await message(await chat(a, id('admin')), two.code));
    const [{ name }] = await q<{ name: string }>('SELECT name FROM teams WHERE id=$1', [team.team_id]);
    expect(teamLink.assignee_label).toBe(name);
    const row = { clicks_over: false, clicks_90d: 0, chats: 0, contacts: 0, assigned: 0 };
    expect(await asAdmin((tx) => assigneeReport(tx, a.accountId))).toEqual([
      { ...row, kind: 'member', label: expect.stringContaining('agent'), links: 2, clicks_90d: 3, chats: 2, contacts: 2, assigned: 1 },
      { ...row, kind: 'team', label: name, links: 1 },
      { ...row, kind: 'none', label: null, links: 1, clicks_90d: 1 },
    ]);
    expect(await withTenant(b.users.admin.context, (tx) => assigneeReport(tx, a.accountId))).toEqual([]);
  });
});
