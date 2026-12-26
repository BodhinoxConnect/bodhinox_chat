// Who gets the replies to a campaign (backlog 71) on PostgreSQL with the constrained roles, through the real inbound job. Meta
// and the AI provider are replaced; `sends` holds what a customer would have got.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from '@/lib/ai/auto-reply';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runAutoResolve } from '@/lib/inbox/lifecycle';
import { createRoutingRule } from '@/lib/inbox/routing';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { isQuietCampaignMessage } from './message-origin';
import { savedCampaignReply, saveCampaignReply } from './reply-routing';
import { recordBroadcastThreadMessage } from './thread-message';

// The first access read of a pick can be stale, as if an admin removed the access right after it.
const race = vi.hoisted(() => ({ stale: null as Set<string> | null }));
vi.mock('@/lib/inbox/channel-access', async (original) => {
  const real = await original<typeof import('@/lib/inbox/channel-access')>();
  return { ...real, membersWithChannelAccess: async (...args: Parameters<typeof real.membersWithChannelAccess>) => {
    const { stale } = race;
    race.stale = null;
    return stale ?? real.membersWithChannelAccess(...args);
  } };
});

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture, seq = 0, sends: string[] = [];
const id = (role: FixtureRole, t = a) => t.users[role].userId;
const member = (role: FixtureRole, t = a) => ({ mode: 'member' as const, user_id: id(role, t) });
const makeTeam = async (roles: FixtureRole[], t = a) => {
  const [{ id: teamId }] = await q<{ id: string }>('INSERT INTO teams(account_id,name) VALUES($1,$2) RETURNING id', [t.accountId, `Team ${randomUUID()}`]);
  for (const role of roles) await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3)', [t.accountId, teamId, id(role, t)]);
  return { mode: 'team' as const, team_id: teamId };
};

interface Chat { contactId: string; conversationId: string }
async function chat(owner: string | null = null, numberId = a.whatsappConfigId, contactId?: string): Promise<Chat> {
  contactId ??= (await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone) VALUES($1,$2,$3) RETURNING id',
    [a.accountId, id('owner'), `9198${String(Date.now()).slice(-7)}${String(seq++).padStart(3, '0')}`]))[0].id;
  const [{ id: conversationId }] = await q<{ id: string }>(
    'INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,assigned_agent_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [a.accountId, id('owner'), contactId, numberId, owner]);
  return { contactId, conversationId };
}
interface Setting { mode?: 'bots_first' | 'direct' | null; to?: unknown; hoursAgo?: number; numberId?: string; template?: string; quiet?: boolean }
/** A campaign that was sent to the chat's person. */
async function campaign(c: Chat, { mode = 'direct', to = member('agent'), hoursAgo = 1, numberId = a.whatsappConfigId, template = 'promo', quiet = false }: Setting = {}) {
  const [{ id: broadcastId }] = await q<{ id: string }>(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,whatsapp_config_id,reply_mode,reply_assign_to,quiet_until_reply)
    VALUES($1,$2,'Offer',$3,'sent',$4,$5,$6,$7) RETURNING id`, [a.accountId, id('owner'), template, numberId, mode, mode && JSON.stringify(to), quiet]);
  return { broadcastId, recipientId: await recipient(broadcastId, c, hoursAgo) };
}
async function recipient(broadcastId: string, c: Chat, hoursAgo = 1) {
  return (await q<{ id: string }>(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,whatsapp_message_id)
    VALUES($1,$2,$3,'delivered',now()-make_interval(hours => $4::int),$5) RETURNING id`, [a.accountId, broadcastId, c.contactId, hoursAgo, `wamid.c.${randomUUID()}`]))[0].id;
}
interface Said { type?: string; replyId?: string; to?: string; quickReply?: true; payload?: unknown }
/** A customer message through the real inbound job; `run` is that job and `finish` the AI job it queued, if any. */
async function say(c: Chat, contentText: string | null, { type = 'text', replyId, to, quickReply, payload }: Said = {}) {
  const metaMessageId = `wamid.${randomUUID()}`;
  const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_reply_id,interactive_payload)
    VALUES($1,$2,'customer',$3,$4,$5,$6,$7) RETURNING id`, [a.accountId, c.conversationId, type, contentText, metaMessageId, replyId ?? null, payload ? JSON.stringify(payload) : null]);
  const inJob = <T>(work: () => Promise<T>) => withJobScope({ accountId: a.accountId, role: 'owner' }, work);
  const run = () => inJob(() => processInboundActions({ kind: 'message', accountId: a.accountId, userId: id('owner'), conversationId: c.conversationId, contactId: c.contactId,
    messageId, metaMessageId, interactiveReplyId: replyId ?? null, contentType: type, contentText, ...(to ? { contextMetaId: to } : {}), ...(quickReply ? { templateQuickReply: true } : {}),
    wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false }));
  const jobs = () => q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'messageId'=$3", [a.accountId, AI_AUTO_REPLY_BURST_JOB, messageId]);
  const finish = async () => { for (const { payload: job } of await jobs()) await inJob(() => handleAutoReplyBurstJob(a.accountId, job)); };
  return { messageId, run, finish, waitsForAi: async () => (await jobs()).length === 1 };
}
const tell = async (c: Chat, text: string | null, over?: Said) => { const said = await say(c, text, over); await said.run(); return said; };
const owner = async (c: Chat) => (await q<{ o: string | null }>('SELECT assigned_agent_id AS o FROM conversations WHERE id=$1', [c.conversationId]))[0].o;
const saved = async (recipientId: string) => (await q('SELECT status, reply_message_id AS message, reply_handled_at IS NOT NULL AS handled FROM broadcast_recipients WHERE id=$1', [recipientId]))[0];
const turn = async (broadcastId: string) => (await q<{ last: string | null }>('SELECT reply_last_user_id AS last FROM broadcasts WHERE id=$1', [broadcastId]))[0].last;
const runs = async (c: Chat) => (await q<{ status: string }>('SELECT status FROM flow_runs WHERE conversation_id=$1 ORDER BY started_at', [c.conversationId])).map((r) => r.status);

/** A live flow: says `text` and ends, or asks and waits. */
async function flow(trigger: string, config: unknown, text: string, ask = false) {
  const [{ id: flowId }] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id) VALUES($1,$2,$3,'active',$4,$5,'start') RETURNING id`,
    [a.accountId, id('owner'), text, trigger, JSON.stringify(config)]);
  const nodes: [string, string, unknown][] = [['start', 'start', { next_node_key: 'say' }],
    ask ? ['say', 'collect_input', { prompt_text: text, var_key: 'answer', next_node_key: 'done' }] : ['say', 'send_message', { text, next_node_key: 'done' }], ['done', 'end', {}]];
  for (const [key, type, cfg] of nodes)
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, flowId, key, type, JSON.stringify(cfg)]);
}

describe.skipIf(!fixtureDatabaseUrls())('replies to a campaign on PostgreSQL', { timeout: 120_000 }, () => {
  let secondNumber = '';
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'replies71' }));
    await q('UPDATE whatsapp_config SET access_token=$2, status=$3 WHERE id=$1', [a.whatsappConfigId, encrypt('test-only-token'), 'connected']);
    [{ id: secondNumber }] = await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected') RETURNING id`,
      [a.accountId, id('owner'), `71${Date.now()}`, encrypt('test-only-token')]);
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
      ON CONFLICT(account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, plan_version_id=EXCLUDED.plan_version_id`, [a.accountId]);
    await q('DELETE FROM flows WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM automations WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
    await q('DELETE FROM ai_agents WHERE account_id=$1', [a.accountId]);
    await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,created_by)
      VALUES($1,'gemini','gemini-test','Answer about the shop.',true,true,false,$2)`, [a.accountId, id('owner')]);
    await q(`INSERT INTO ai_agents(account_id,name,role,instructions,channels,enabled,created_by) VALUES($1,'Ana','general','Answer about the shop.',ARRAY['whatsapp'],true,$2)`, [a.accountId, id('owner')]);
    await flow('keyword', { keywords: ['zebra'] }, 'Flow answer');
    await flow('keyword', { keywords: ['survey'] }, 'Your name?', true);
    await flow('template_reply', { template_name: 'promo', buttons: ['Order now'] }, 'Button answer');
    const [{ id: rule }] = await q<{ id: string }>(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,'Giraffe','keyword_match','{"keywords":["giraffe"],"match_type":"contains"}',true,'whatsapp') RETURNING id`, [a.accountId, id('owner')]);
    await q(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message','{"text":"Rule answer"}',0)`, [a.accountId, rule]);
    // Whatever a campaign does not decide goes to the owner.
    await q('DELETE FROM routing_rules WHERE account_id=$1', [a.accountId]);
    await createRoutingRule(a.users.admin.context, { name: 'All', enabled: true, conditions: {}, reassign_after_minutes: null, assign_to: { mode: 'member', user_id: id('owner') } });
  }, 120_000);
  beforeEach(() => {
    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'true');
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', '');
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
    sends = [];
    race.stale = null;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { text?: { body?: string } } : {};
      if (body.text?.body) sends.push(body.text.body);
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); setAiTransportForTests(null); });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  describe('directly', () => {
    it.each([['a flow', 'zebra'], ['a rule', 'giraffe'], ['the AI', 'When do you open?']])('gives the first reply to the member before %s, and only that reply', async (_who, words) => {
      const c = await chat(), { recipientId } = await campaign(c);
      const first = await tell(c, words);
      // Again, with no older campaign left to look at.
      await first.run();
      expect(sends).toEqual([]);
      expect(await runs(c)).toEqual([]);
      expect(await first.waitsForAi()).toBe(false);
      expect(await owner(c)).toBe(id('agent'));
      expect(await saved(recipientId)).toEqual({ status: 'replied', message: first.messageId, handled: true });
      // The next message is an ordinary one: flows answer again.
      await tell(c, 'zebra');
      expect(sends).toEqual(['Flow answer']);
      expect(await owner(c)).toBe(id('agent'));
    });

    it('[DUR] a repeated job decides the same: nobody else gets the chat, no bot answers, no older campaign is counted', async () => {
      const c = await chat(), team = await makeTeam(['admin', 'agent']), order = [id('admin'), id('agent')].sort();
      const older = await campaign(c, { hoursAgo: 5, mode: null }), { broadcastId, recipientId } = await campaign(c, { to: team });
      const first = await say(c, 'zebra');
      await first.run();
      await first.run();
      expect(await owner(c)).toBe(order[0]);
      expect(await turn(broadcastId)).toBe(order[0]);
      expect(sends).toEqual([]);
      expect(await saved(recipientId)).toMatchObject({ message: first.messageId });
      expect(await saved(older.recipientId)).toEqual({ status: 'delivered', message: null, handled: false });
    });

    it('[DUR] two workers: the same message gives one chat once, two chats take two turns', async () => {
      const team = await makeTeam(['admin', 'agent']), order = [id('admin'), id('agent')].sort();
      const c = await chat(), older = await campaign(c, { hoursAgo: 5, to: team }), { broadcastId } = await campaign(c, { to: team });
      const first = await say(c, 'zebra');
      // The stage checkpoints may refuse the slower worker; its retry then finds everything decided.
      const both = await Promise.allSettled([first.run(), first.run()]);
      expect(both.some((r) => r.status === 'fulfilled')).toBe(true);
      await first.run();
      expect(await owner(c)).toBe(order[0]);
      expect(sends).toEqual([]);
      expect(await saved(older.recipientId)).toMatchObject({ status: 'delivered' });
      // The slower worker had looked up the older campaign before: the message still counts once.
      expect(await saveCampaignReply({ accountId: a.accountId, contactId: c.contactId, recipientId: older.recipientId, messageId: first.messageId, mayAssign: false })).toBe(false);
      expect(await saved(older.recipientId)).toMatchObject({ status: 'delivered' });
      expect(await turn(broadcastId)).toBe(order[0]);
      const chats = [await chat(), await chat()];
      for (const other of chats) await recipient(broadcastId, other);
      await Promise.all((await Promise.all(chats.map((other) => say(other, 'hello')))).map((said) => said.run()));
      expect((await Promise.all(chats.map(owner))).sort()).toEqual(order);
    });

    it('[DUR] replies arriving together never pass a chat limit: one member, a team, two campaigns with the same member', async () => {
      const people = [a.accountId, [id('admin'), id('agent')]];
      const given = async (chats: Chat[]) => (await Promise.all(chats.map(owner))).filter((o) => o !== id('owner')).sort();
      const together = async (targets: unknown[]) => {
        await q('UPDATE conversations SET assigned_agent_id=NULL WHERE account_id=$1 AND assigned_agent_id=ANY($2::uuid[])', people);
        const chats: Chat[] = [];
        const campaigns: string[] = [];
        for (let i = 0; i < 8; i++) {
          const c = await chat();
          chats.push(c);
          const at = i % targets.length;
          if (campaigns[at]) await recipient(campaigns[at], c); else campaigns[at] = (await campaign(c, { to: targets[at] })).broadcastId;
        }
        const said = [];
        for (const c of chats) said.push(await say(c, 'hello there'));
        await Promise.all(said.map((s) => s.run()));
        return given(chats);
      };
      await q('UPDATE account_memberships SET max_open_conversations=1 WHERE account_id=$1 AND user_id=ANY($2::uuid[])', people);
      try {
        expect(await together([member('agent')])).toEqual([id('agent')]);
        expect(await together([await makeTeam(['admin', 'agent'])])).toEqual([id('admin'), id('agent')].sort());
        expect(await together([member('agent'), member('agent')])).toEqual([id('agent')]);
      } finally {
        await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1 AND user_id=ANY($2::uuid[])', people);
      }
    });

    it('nobody available (away, no access, viewer, left, team gone, access lost meanwhile): the bots and the rules, as usual, also after a retry', async () => {
      const key = [a.accountId, id('agent')];
      const team = await makeTeam(['agent']);
      await q('DELETE FROM teams WHERE id=$1', [team.team_id]);
      const cases: [string, unknown, () => Promise<unknown>, () => Promise<unknown>][] = [
        ['away', member('agent'), () => q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", key), () => q('DELETE FROM member_presence WHERE account_id=$1 AND user_id=$2', key)],
        ['no access', member('agent'), () => q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', key), () => q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', key)],
        ['lost access', member('agent'), async () => { await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', key); race.stale = new Set([id('agent')]); }, () => q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', key)],
        ['viewer', member('viewer'), async () => {}, async () => {}],
        ['left', { mode: 'member', user_id: randomUUID() }, async () => {}, async () => {}],
        ['another workspace', member('agent', b), async () => {}, async () => {}],
        ['team gone', team, async () => {}, async () => {}],
      ];
      for (const [name, to, before, after] of cases) {
        const c = await chat(), { recipientId } = await campaign(c, { to });
        sends = [];
        await before();
        let said;
        try { said = await tell(c, 'zebra'); } finally { await after(); }
        expect(sends, name).toEqual(['Flow answer']);
        expect(await owner(c), name).toBe(id('owner'));
        expect(await saved(recipientId), name).toMatchObject({ handled: true });
        await said.run();
        expect(await owner(c), name).toBe(id('owner'));
        expect(sends, name).toEqual(['Flow answer']);
      }
    });

    it('a chat that belongs to someone stays with them, and no bot answers', async () => {
      const c = await chat(id('admin')), { recipientId } = await campaign(c);
      await tell(c, 'zebra');
      expect(await owner(c)).toBe(id('admin'));
      expect(sends).toEqual([]);
      expect(await saved(recipientId)).toMatchObject({ handled: true });
      // Given back later: the campaign had its turn.
      await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [c.conversationId]);
      await tell(c, 'giraffe');
      expect(await owner(c)).toBe(id('owner'));
    });

    it('STOP comes first: it is recorded, nobody gets the chat and the next message is an ordinary one', async () => {
      const c = await chat(), { recipientId } = await campaign(c);
      await tell(c, 'STOP');
      expect(await q('SELECT opted_out_at IS NOT NULL AS out FROM contacts WHERE id=$1', [c.contactId])).toEqual([{ out: true }]);
      expect(await owner(c)).toBeNull();
      expect(await saved(recipientId)).toMatchObject({ status: 'replied', handled: true });
      await tell(c, 'START');
      await tell(c, 'giraffe');
      expect(await owner(c)).toBe(id('owner'));
      const tap = await chat();
      await campaign(tap);
      await tell(tap, 'STOP', { type: 'interactive', replyId: 'STOP', quickReply: true });
      expect(await owner(tap)).toBeNull();
      expect(await q('SELECT opted_out_at IS NOT NULL AS out FROM contacts WHERE id=$1', [tap.contactId])).toEqual([{ out: true }]);
    });

    it('a running flow gets its answer first; the chat is given when it is done', async () => {
      const c = await chat();
      await tell(c, 'survey');
      expect(await runs(c)).toEqual(['active']);
      // The rule gave the chat to nobody: the flow had it.
      expect(await owner(c)).toBeNull();
      await campaign(c, { hoursAgo: 0 });
      await tell(c, 'Asha');
      expect(await runs(c)).toEqual(['completed']);
      expect(await owner(c)).toBe(id('agent'));
    });

    it('a rule that waits for the answer goes first, a switched-off one does not', async () => {
      const [{ id: rule }] = await q<{ id: string }>(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
        VALUES($1,$2,'Waits','keyword_match','{"keywords":["never said"],"match_type":"exact"}',true,'whatsapp') RETURNING id`, [a.accountId, id('owner')]);
      const waitingFor = async () => {
        const c = await chat();
        await campaign(c);
        await q(`INSERT INTO automation_pending_executions(account_id,automation_id,user_id,contact_id,next_step_position,context,run_at,status)
          VALUES($1,$2,$3,$4,0,'{}',now()+interval '1 day','awaiting_reply')`, [a.accountId, rule, id('owner'), c.contactId]);
        return c;
      };
      try {
        // Not taken before the bots: the rule and the flows have their usual turn.
        await tell(await waitingFor(), 'zebra');
        expect(sends).toEqual(['Flow answer']);
        sends = [];
        const c = await waitingFor();
        await q('UPDATE automations SET is_active=false WHERE id=$1', [rule]);
        await tell(c, 'zebra');
        expect(sends).toEqual([]);
        expect(await owner(c)).toBe(id('agent'));
      } finally {
        await q('DELETE FROM automations WHERE id=$1', [rule]);
      }
    });

    it('a button with its own flow or rule comes first, any other button goes to the member', async () => {
      const tap = async (c: Chat, recipientId: string, title: string) => {
        const [{ to }] = await q<{ to: string }>('SELECT whatsapp_message_id AS to FROM broadcast_recipients WHERE id=$1', [recipientId]);
        return tell(c, title, { type: 'interactive', replyId: title, to });
      };
      const own = await chat();
      await tap(own, (await campaign(own)).recipientId, 'Order now');
      expect(sends).toEqual(['Button answer']);
      expect(await owner(own)).toBe(id('agent'));
      const [{ id: rule }] = await q<{ id: string }>(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
        VALUES($1,$2,'Tap','interactive_reply','{"reply_ids":["Call me"]}',true,'whatsapp') RETURNING id`, [a.accountId, id('owner')]);
      await q(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message','{"text":"Tap answer"}',0)`, [a.accountId, rule]);
      sends = [];
      const ruled = await chat();
      await tap(ruled, (await campaign(ruled)).recipientId, 'Call me');
      expect(sends).toEqual(['Tap answer']);
      await q('DELETE FROM automations WHERE id=$1', [rule]);
      sends = [];
      const plain = await chat();
      await tap(plain, (await campaign(plain)).recipientId, 'zebra');
      expect(sends).toEqual([]);
      expect(await owner(plain)).toBe(id('agent'));
    });

    it('a submitted form is not silenced', async () => {
      const c = await chat();
      await campaign(c);
      await tell(c, 'zebra form', { type: 'interactive', payload: { form: { form_id: null, form_name: null, answers: { name: 'Asha' }, trusted: false, flow_run_id: null, node_key: null } } });
      expect(await owner(c)).toBe(id('agent'));
      expect(await q("SELECT stage FROM inbound_action_steps s JOIN messages m ON m.id=s.message_id WHERE m.conversation_id=$1 AND stage='flow'", [c.conversationId])).toHaveLength(1);
    });

    it('a chat in Spam is given to nobody', async () => {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
      const c = await chat(), { recipientId } = await campaign(c);
      await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id=$1", [c.conversationId]);
      await tell(c, 'hello');
      expect(await owner(c)).toBeNull();
      // "Not spam" later: the campaign had its turn.
      expect(await saved(recipientId)).toMatchObject({ handled: true });
      await q('UPDATE conversations SET spam_at=NULL, spam_reason=NULL WHERE id=$1', [c.conversationId]);
      await tell(c, 'giraffe');
      expect(await owner(c)).toBe(id('owner'));
    });
  });

  describe('bots first', () => {
    it('the member gets the chat after a flow answered, instead of the routing rules', async () => {
      const c = await chat();
      await campaign(c, { mode: 'bots_first' });
      await tell(c, 'zebra');
      expect(sends).toEqual(['Flow answer']);
      expect(await owner(c)).toBe(id('agent'));
    });

    it('waits for the AI, also without tracked links: an answer keeps the chat, a hand-off gives it to the member', async () => {
      const c = await chat(), { recipientId } = await campaign(c, { mode: 'bots_first' });
      const first = await tell(c, 'When do you open?');
      expect(await first.waitsForAi()).toBe(true);
      expect(await owner(c)).toBeNull();
      await first.finish();
      expect(sends).toHaveLength(1);
      expect(await owner(c)).toBeNull();
      expect(await saved(recipientId)).toMatchObject({ handled: false });
      const second = await tell(c, 'Can I talk to someone? [[fake:handoff]]');
      expect(await owner(c)).toBeNull();
      await second.finish();
      expect(await owner(c)).toBe(id('agent'));
      expect(await saved(recipientId)).toMatchObject({ handled: true });
    });

    it('a chat that belonged to someone at the first reply goes to the rules when they give it back', async () => {
      const c = await chat(id('admin')), { recipientId } = await campaign(c, { mode: 'bots_first' });
      await tell(c, 'zebra');
      expect(await owner(c)).toBe(id('admin'));
      expect(await saved(recipientId)).toMatchObject({ handled: true });
      await q('UPDATE conversations SET assigned_agent_id=NULL WHERE id=$1', [c.conversationId]);
      await tell(c, 'giraffe');
      expect(await owner(c)).toBe(id('owner'));
    });

    it('a hand-off more than 24 hours after the reply goes to the rules', async () => {
      const c = await chat(), { recipientId } = await campaign(c, { mode: 'bots_first' });
      await (await tell(c, 'When do you open?')).finish();
      await q("UPDATE broadcast_recipients SET replied_at=now()-interval '25 hours' WHERE id=$1", [recipientId]);
      await tell(c, 'giraffe');
      expect(await owner(c)).toBe(id('owner'));
    });
  });

  it('counts only the first reply within 72 hours, to the number that sent the campaign, and not one to an older campaign', async () => {
    const late = await chat();
    await campaign(late, { hoursAgo: 73 });
    await tell(late, 'giraffe');
    expect(await owner(late)).toBe(id('owner'));

    const here = await chat(), there = await chat(null, secondNumber, here.contactId);
    const { recipientId } = await campaign(here);
    await tell(there, 'giraffe');
    expect(await owner(there)).toBe(id('owner'));
    expect(await saved(recipientId)).toMatchObject({ status: 'delivered', message: null });
    await tell(here, 'giraffe');
    expect(await owner(here)).toBe(id('agent'));

    // Two campaigns: the first reply is for the newer one; the next message still counts for the older one, but gives nobody the chat.
    const both = await chat(), old = await campaign(both, { hoursAgo: 9 });
    await campaign(both, { mode: null });
    sends = [];
    const messages = [await tell(both, 'giraffe'), await tell(both, 'giraffe')];
    expect(sends).toEqual(['Rule answer', 'Rule answer']);
    expect(await owner(both)).toBe(id('owner'));
    expect(await saved(old.recipientId)).toEqual({ status: 'replied', message: messages[1].messageId, handled: true });
    await messages[1].run();
    expect(sends).toHaveLength(2);
  });

  it('[RLS] another workspace neither sees nor uses the saved reply', async () => {
    const c = await chat(), { broadcastId } = await campaign(c);
    const { messageId } = await tell(c, 'hello');
    expect(await savedCampaignReply({ accountId: a.accountId, contactId: c.contactId, messageId })).toEqual({ mayAssign: true });
    expect(await savedCampaignReply({ accountId: b.accountId, contactId: c.contactId, messageId })).toBeNull();
    const steal = await withTenant({ accountId: b.accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE broadcasts SET reply_mode=NULL, reply_assign_to=NULL WHERE id=${broadcastId}::uuid`, getWorkerPrisma());
    expect(steal).toBe(0);
  });

  it('switch off, also turned off later: replies are marked and routed as before', async () => {
    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', '');
    const c = await chat(), { recipientId } = await campaign(c);
    await tell(c, 'zebra');
    expect(sends).toEqual(['Flow answer']);
    expect(await owner(c)).toBe(id('owner'));
    expect(await saved(recipientId)).toEqual({ status: 'replied', message: null, handled: false });

    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'true');
    const waiting = await chat(), later = await campaign(waiting, { mode: 'bots_first' });
    await (await tell(waiting, 'When do you open?')).finish();
    expect(await saved(later.recipientId)).toMatchObject({ handled: false });
    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', '');
    await tell(waiting, 'giraffe');
    expect(await owner(waiting)).toBe(id('owner'));
    expect(fakeCalls().length).toBeGreaterThan(0);
  });

  it('deleting the member or the team is not blocked by a campaign that names them', async () => {
    const c = await chat(), team = await makeTeam(['agent']);
    await campaign(c, { to: team });
    await expect(q('DELETE FROM teams WHERE id=$1', [team.team_id])).resolves.toBeDefined();
    await expect(q("INSERT INTO broadcasts(account_id,user_id,name,template_name,reply_mode) VALUES($1,$2,'x','x','direct')", [a.accountId, id('owner')])).rejects.toMatchObject({ code: '23514' });
    await expect(q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,reply_mode,reply_assign_to) VALUES($1,$2,'x','x','direct','{"mode":"team"}')`, [a.accountId, id('owner')])).rejects.toMatchObject({ code: '23514' });
  });

  describe('keep chats down until they reply', () => {
    const place = async (c: Chat) => (await q('SELECT status, last_message_text AS text, last_message_at AS at, unread_count AS unread FROM conversations WHERE id=$1', [c.conversationId]))[0];
    const deliver = (c: Chat, broadcastId: string) => recordBroadcastThreadMessage({ accountId: a.accountId, broadcastId, broadcastName: 'Offer', contactId: c.contactId,
      whatsappConfigId: a.whatsappConfigId, messageId: `wamid.t.${randomUUID()}`, templateName: 'promo', contentText: 'Our offer', mediaUrl: null });
    it('saves the message in the chat and leaves the chat where it is; without the setting or the switch it moves up', async () => {
      const c = await chat();
      await q("UPDATE conversations SET last_message_text='Thanks', last_message_at=now()-interval '9 days' WHERE id=$1", [c.conversationId]);
      const before = await place(c);
      const quiet = await campaign(c, { mode: null, quiet: true });
      expect(await deliver(c, quiet.broadcastId)).toBe(true);
      expect(await place(c)).toEqual(before);
      const [message] = await q<{ interactive_payload: unknown }>("SELECT interactive_payload FROM messages WHERE conversation_id=$1 AND content_text='Our offer'", [c.conversationId]);
      expect(isQuietCampaignMessage(message.interactive_payload)).toBe(true);
      // The answer brings the chat up.
      await ingestInboundMessage({ accountId: a.accountId, userId: id('owner'), contactId: c.contactId, conversationId: c.conversationId, metaMessageId: `wamid.${randomUUID()}`,
        contentType: 'text', contentText: 'Yes please', mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false });
      const up = await place(c);
      expect(up).toMatchObject({ text: 'Yes please', unread: 1 });
      expect((up.at as Date).getTime()).toBeGreaterThan((before.at as Date).getTime());
      vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', '');
      await deliver(c, quiet.broadcastId);
      expect(await place(c)).toMatchObject({ text: 'Our offer' });
      vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'true');
      await q("UPDATE conversations SET last_message_text='Thanks' WHERE id=$1", [c.conversationId]);
      await deliver(c, (await campaign(c)).broadcastId);
      expect(await place(c)).toMatchObject({ text: 'Our offer' });
    });
  });

  it('a kept-down message does not hide a customer who waits for an answer from auto-resolve', async () => {
    await q(`INSERT INTO workspace_inbox_settings(account_id,auto_resolve_after_hours) VALUES($1,24)
      ON CONFLICT(account_id) DO UPDATE SET auto_resolve_after_hours=24`, [a.accountId]);
    try {
      const idle = async (from: 'customer' | 'bot', quiet: boolean) => {
        const c = await chat();
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
          VALUES($1,$2,$3,'text','Hello?',$4,now()-interval '3 days')`, [a.accountId, c.conversationId, from, `wamid.${randomUUID()}`]);
        await recordBroadcastThreadMessage({ accountId: a.accountId, broadcastId: (await campaign(c, { mode: null, quiet })).broadcastId, broadcastName: 'Offer', contactId: c.contactId,
          whatsappConfigId: a.whatsappConfigId, messageId: `wamid.t.${randomUUID()}`, templateName: 'promo', contentText: 'Our offer', mediaUrl: null });
        await q("UPDATE conversations SET lifecycle_state='bot', last_message_at=now()-interval '3 days' WHERE id=$1", [c.conversationId]);
        return c;
      };
      const waits = await idle('customer', true), answered = await idle('bot', true), usual = await idle('customer', false);
      const state = async (c: Chat) => (await q<{ s: string }>('SELECT lifecycle_state AS s FROM conversations WHERE id=$1', [c.conversationId]))[0].s;
      expect(await state(waits)).toBe('bot');
      await runAutoResolve(a.accountId);
      expect(await state(waits)).toBe('bot');
      expect(await state(answered)).toBe('resolved');
      // An ordinary campaign message is still the last word, as before.
      expect(await state(usual)).toBe('resolved');
    } finally {
      await q('UPDATE workspace_inbox_settings SET auto_resolve_after_hours=NULL WHERE account_id=$1', [a.accountId]);
    }
  });

  describe('the setting', () => {
    let templateId = '';
    beforeAll(async () => {
      templateId = (await q<{ id: string }>("INSERT INTO message_templates(account_id,user_id,name,body_text,status) VALUES($1,$2,$3,'Hello','APPROVED') RETURNING id", [a.accountId, id('owner'), `replies_${Date.now()}`]))[0].id;
    });
    const create = (over: Record<string, unknown>, role: FixtureRole = 'agent') => createCampaign(a.users[role].context,
      { name: 'Offer', templateId, audience: { type: 'all' }, variables: {}, whatsappConfigId: a.whatsappConfigId, ...over });
    it('is saved for a member or team of this workspace only, by someone who may send campaigns, and refused with the switch off', async () => {
      const team = await makeTeam(['agent']), foreignTeam = await makeTeam(['agent'], b);
      const { id: broadcastId } = await create({ replies: { mode: 'direct', assignTo: team }, quietUntilReply: true });
      expect(await q('SELECT reply_mode, reply_assign_to, quiet_until_reply FROM broadcasts WHERE id=$1', [broadcastId])).toEqual([{ reply_mode: 'direct', reply_assign_to: team, quiet_until_reply: true }]);
      const plain = await create({});
      expect(await q('SELECT reply_mode, reply_assign_to, quiet_until_reply FROM broadcasts WHERE id=$1', [plain.id])).toEqual([{ reply_mode: null, reply_assign_to: null, quiet_until_reply: false }]);
      for (const assignTo of [member('viewer'), member('agent', b), foreignTeam, { mode: 'member', user_id: randomUUID() }, { mode: 'round_robin', user_ids: [id('agent')] }])
        await expect(create({ replies: { mode: 'bots_first', assignTo } }), JSON.stringify(assignTo)).rejects.toMatchObject({ status: 400 });
      await expect(create({ replies: { mode: 'direct', assignTo: member('agent') } }, 'viewer')).rejects.toMatchObject({ status: 403 });
      vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', '');
      await expect(create({ replies: { mode: 'direct', assignTo: member('agent') } })).rejects.toMatchObject({ status: 400 });
      await expect(create({ quietUntilReply: true })).rejects.toMatchObject({ status: 400 });
    });
    it('a draft keeps it, and drops it with the switch off', async () => {
      const replies = { mode: 'bots_first' as const, assignTo: member('agent') };
      const draft = { name: 'Draft', channel: 'whatsapp', templateId, audience: { type: 'all' }, replies, quietUntilReply: true };
      const { id: draftId } = await saveCampaignDraft(a.users.agent.context, draft);
      expect(await loadCampaignDraft(a.users.agent.context, draftId)).toMatchObject({ replies, quietUntilReply: true });
      vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', '');
      const reopened = await loadCampaignDraft(a.users.agent.context, draftId);
      expect(reopened).not.toHaveProperty('replies');
      expect(reopened).not.toHaveProperty('quietUntilReply');
    });
  });
});
