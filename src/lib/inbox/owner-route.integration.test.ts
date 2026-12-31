// A03 (233) on a real PostgreSQL with the constrained roles: a new chat goes to its contact's owner, by the checks of a routing
// rule, after a tracked link and before the rules; the AI goes first; races; tenancy; the setting route and the switch.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('next/cache', () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn(), updateTag: vi.fn(), unstable_cache: (fn: unknown) => fn, cacheTag: vi.fn(), cacheLife: vi.fn() }));
// As in channel-access-gaps: the first access read of a pick can be stale, as if an admin removed the access right after it; or fail.
const race = vi.hoisted(() => ({ stale: null as Set<string> | null, fail: false }));
vi.mock('@/lib/inbox/channel-access', async (original) => {
  const real = await original<typeof import('@/lib/inbox/channel-access')>();
  return {
    ...real,
    membersWithChannelAccess: async (...args: Parameters<typeof real.membersWithChannelAccess>) => {
      const { stale, fail } = race;
      race.stale = null; race.fail = false;
      // A failed statement, so the transaction it runs in is broken like in life.
      if (fail) await args[0].$queryRaw`SELECT 1/0`;
      return stale ?? real.membersWithChannelAccess(...args);
    },
  };
});

import { GET as getSettings, PUT as putSettings } from '@/app/api/inbox/settings/route';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { attributeChatLink } from '@/lib/chat-links/attribute';
import { createLink } from '@/lib/chat-links/store';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { callRoute } from '@/test/tenancy/request-scope';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { applyInboundLifecycle, type InboundLifecycleInput } from './lifecycle';
import { createRoutingRule } from './routing';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())("[TEN-01] new chats go to the contact's owner (A03 233, real database)", { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture;
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let ruleId = '', n = 0;

  type Chat = { contactId: string; conversationId: string };
  /** A chat nobody has; its contact belongs to `contactOwner`. */
  async function chat(contactOwner: string | null = agent.userId): Promise<Chat> {
    const [{ id: contactId }] = await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,owner_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
      [a.accountId, owner.userId, `9196${String(Date.now()).slice(-6)}${String(++n).padStart(4, '0')}`, contactOwner]);
    const [{ id: conversationId }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
      [a.accountId, owner.userId, contactId, a.whatsappConfigId]);
    return { contactId, conversationId };
  }
  async function message(c: Chat, code?: string): Promise<InboundLifecycleInput> {
    const text = code ? `Hi (ref ${code})` : 'Hi';
    const [{ id: messageId }] = await q<{ id: string }>(
      "INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text',$3) RETURNING id::text AS id", [a.accountId, c.conversationId, text]);
    if (code) await attributeChatLink({ accountId: a.accountId, conversationId: c.conversationId, messageId, text });
    return { accountId: a.accountId, ...c, messageId, text: 'Hi' };
  }
  const botMessage = (c: Chat) => q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,ai_generated) VALUES($1,$2,'bot','text','auto',true)", [a.accountId, c.conversationId]);
  const inbound = async (c: Chat) => applyInboundLifecycle(await message(c));
  const row = async (c: Chat) => (await q('SELECT assigned_agent_id::text AS assignee, lifecycle_state AS state FROM conversations WHERE id=$1', [c.conversationId]))[0];
  const setting = (on: boolean, mode = 'rules') => q(`INSERT INTO workspace_inbox_settings(account_id,route_to_contact_owner,auto_assign_mode) VALUES($1,$2,$3)
    ON CONFLICT (account_id) DO UPDATE SET route_to_contact_owner=EXCLUDED.route_to_contact_owner,auto_assign_mode=EXCLUDED.auto_assign_mode`, [a.accountId, on, mode]);
  /** By the owner: no rule, and it does not come back for another member. */
  const toOwner = () => ({ state: 'assigned', routedTo: agent.userId, ruleId: null });
  const toRule = () => ({ state: 'assigned', routedTo: owner.userId, ruleId });
  /** The owner cannot take it: the rules decide at once. */
  const expectRule = async (c?: Chat) => expect(await inbound(c ?? await chat())).toMatchObject(toRule());

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'a03owner' });
    a = pair.a;
    ({ owner, admin, agent, viewer } = a.users);
    await q("UPDATE whatsapp_config SET display_phone_number='919876500003' WHERE id=$1", [a.whatsappConfigId]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true');
    for (const table of ['routing_rules', 'assignment_cursors', 'member_presence', 'agent_shifts', 'member_channel_scopes', 'chat_link_attributions', 'conversations'])
      await q(`DELETE FROM ${table} WHERE account_id=$1`, [a.accountId]);
    await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1', [a.accountId]);
    await setting(true);
    ruleId = (await createRoutingRule(admin.context, { name: 'All', enabled: true, conditions: {}, reassign_after_minutes: null, assign_to: { mode: 'member', user_id: owner.userId } })).id;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('goes to the owner before the rules, in rules and in basic mode; a contact without an owner goes to the rules', async () => {
    const c = await chat();
    expect(await inbound(c)).toMatchObject(toOwner());
    expect(await row(c)).toEqual({ assignee: agent.userId, state: 'assigned' });
    await expectRule(await chat(null));
    await setting(true, 'basic');
    expect(await inbound(await chat())).toMatchObject(toOwner());
    expect(await inbound(await chat(null))).toMatchObject({ state: 'requesting', routedTo: null });
    // The chat of somebody else stays theirs.
    const taken = await chat();
    await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [taken.conversationId, admin.userId]);
    expect(await inbound(taken)).toMatchObject({ state: 'assigned', routedTo: null });
    expect((await row(taken)).assignee).toBe(admin.userId);
  });

  it('gives today\'s result with the switch or the setting off, and assigns nothing with automatic assignment off', async () => {
    await setting(true, 'off');
    const c = await chat();
    expect(await inbound(c)).toMatchObject({ state: 'requesting', routedTo: null });
    await setting(false);
    await expectRule(c);
    await setting(true);
    vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
    await expectRule();
    for (const [aiTurn, result] of [['deferred', toRule()], ['ended', { state: 'requesting', routedTo: null }]] as const)
      expect(await applyInboundLifecycle({ ...await message(await chat()), aiTurn })).toMatchObject(result);
  });

  it('passes an owner who is away, full, off shift or without access to the number', async () => {
    const key = [a.accountId, agent.userId];
    await q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", key);
    await expectRule();
    await q('DELETE FROM member_presence WHERE account_id=$1', [a.accountId]);

    await q('UPDATE account_memberships SET max_open_conversations=1 WHERE account_id=$1 AND user_id=$2', key);
    expect(await inbound(await chat())).toMatchObject(toOwner());
    await expectRule();
    await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1 AND user_id=$2', key);

    for (const name of ['ROUTING_V2_ENABLED', 'WORKING_HOURS_V2_ENABLED']) vi.stubEnv(name, 'true');
    // One minute, two days from now: off shift at any time and in any time zone.
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7];
    await q('INSERT INTO agent_shifts(account_id,user_id,weekday,start_minute,end_minute) VALUES($1,$2,$3,60,61)', [...key, day]);
    await expectRule();
    await q('DELETE FROM agent_shifts WHERE account_id=$1', [a.accountId]);

    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', key);
    await expectRule();
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [...key, a.whatsappConfigId]);
    expect(await inbound(await chat())).toMatchObject(toOwner());
  });

  it('a campaign the chat answers (backlog 71) goes before the owner; when it finds nobody, the owner is next', async () => {
    vi.stubEnv('CAMPAIGN_REPLY_ROUTING_ENABLED', 'true');
    for (const [target, gets] of [[admin.userId, admin.userId], [viewer.userId, agent.userId]]) {
      const c = await chat(), input = await message(c);
      const [{ id: broadcastId }] = await q<{ id: string }>(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,whatsapp_config_id,reply_mode,reply_assign_to)
        VALUES($1,$2,'Offer','promo','sent',$3,'bots_first',$4) RETURNING id::text AS id`, [a.accountId, owner.userId, a.whatsappConfigId, JSON.stringify({ mode: 'member', user_id: target })]);
      await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,replied_at,reply_message_id,whatsapp_message_id)
        VALUES($1,$2,$3,'replied',now()-interval '1 hour',now(),$4,$5)`, [a.accountId, broadcastId, c.contactId, input.messageId, `wamid.${randomUUID()}`]);
      expect(await applyInboundLifecycle({ ...input, aiTurn: 'deferred' })).toMatchObject({ state: 'requesting', routedTo: null });
      expect(await applyInboundLifecycle({ ...input, aiTurn: 'ended' })).toMatchObject({ state: 'assigned', routedTo: gets, ruleId: null });
    }
  });

  it('passes an owner who is a viewer, left the workspace, or belongs to another one', async () => {
    await expectRule(await chat(viewer.userId));
    const left = pair.b.users.admin.userId;
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [a.accountId, left]);
    expect(await inbound(await chat(left))).toMatchObject({ routedTo: left });
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [a.accountId, left]);
    await expectRule(await chat(left));
    await expectRule(await chat(pair.b.users.agent.userId));
  });

  it('a custom role counts at its chats level; agents who see only their own chats still get them', async () => {
    const give = async (access: CustomRole['access']) => {
      const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access)
        VALUES(${a.accountId}::uuid,${`Role ${randomUUID().slice(0, 8)}`},'admin',${JSON.stringify(access)}::jsonb) RETURNING id::text AS id`;
      await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole: 'admin', access })},custom_role_id=${role.id}::uuid
        WHERE account_id=${a.accountId}::uuid AND user_id=${agent.userId}::uuid`;
    };
    try {
      for (const chats of ['none', 'viewer'] as const) { await give({ chats }); await expectRule(); }
      await give({ chats: 'agent' });
      await q("UPDATE workspace_inbox_settings SET agent_visibility='assigned' WHERE account_id=$1", [a.accountId]);
      expect(await inbound(await chat())).toMatchObject(toOwner());
    } finally {
      await q("UPDATE account_memberships SET role='agent',custom_role_id=NULL WHERE account_id=$1 AND user_id=$2", [a.accountId, agent.userId]);
      await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [a.accountId]);
    }
  });

  it('a tracked link goes first; when its member cannot take the chat, the owner does', async () => {
    vi.stubEnv('CHAT_SOURCE_TRACKING_ENABLED', 'true');
    const link = await withTenant(admin.context, (tx) => createLink(tx, { ...admin.context, userId: admin.userId },
      { name: 'Link', whatsappConfigId: a.whatsappConfigId, assignTo: { mode: 'member', user_id: admin.userId } }));
    expect(await applyInboundLifecycle(await message(await chat(), link.code))).toMatchObject({ routedTo: admin.userId, ruleId: null });
    await q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", [a.accountId, admin.userId]);
    expect(await applyInboundLifecycle(await message(await chat(), link.code))).toMatchObject(toOwner());
  });

  it('bots and the AI answer first; the owner gets the chat when the AI ended without an answer', async () => {
    const answered = await chat();
    const input = await message(answered);
    await botMessage(answered);
    expect(await applyInboundLifecycle(input)).toMatchObject({ state: 'bot', routedTo: null });
    expect(await row(answered)).toEqual({ assignee: null, state: 'bot' });

    const waits = await message(await chat());
    expect(await applyInboundLifecycle({ ...waits, aiTurn: 'deferred' })).toMatchObject({ state: 'requesting', routedTo: null });
    expect(await applyInboundLifecycle({ ...waits, aiTurn: 'ended', text: '' })).toMatchObject(toOwner());
    // Away meanwhile: the rules, so the chat never waits for them.
    const late = await message(await chat());
    expect(await applyInboundLifecycle({ ...late, aiTurn: 'deferred' })).toMatchObject({ routedTo: null });
    await q("INSERT INTO member_presence(account_id,user_id,status,manual_away) VALUES($1,$2,'away',true)", [a.accountId, agent.userId]);
    expect(await applyInboundLifecycle({ ...late, aiTurn: 'ended', text: '' })).toMatchObject(toRule());
    // An owner who cannot take it holds nothing back.
    expect(await applyInboundLifecycle({ ...await message(await chat()), aiTurn: 'deferred' })).toMatchObject(toRule());
    // An older AI turn leaves the chat to the newer message.
    await q('DELETE FROM member_presence WHERE account_id=$1', [a.accountId]);
    const c = await chat(), older = await message(c);
    const newer = await message(c);
    expect(await applyInboundLifecycle({ ...older, aiTurn: 'ended', text: '' })).toMatchObject({ routedTo: null });
    expect(await applyInboundLifecycle({ ...newer, aiTurn: 'ended', text: '' })).toMatchObject(toOwner());
  });

  it('two messages at once never put the owner over the limit, and one chat gets one assignee', async () => {
    await q('UPDATE account_memberships SET max_open_conversations=1 WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
    const inputs = [await message(await chat()), await message(await chat())];
    const results = await Promise.all(inputs.map((input) => applyInboundLifecycle(input)));
    expect(results.map((r) => r.routedTo).sort()).toEqual([agent.userId, owner.userId].sort());
    await q('UPDATE account_memberships SET max_open_conversations=NULL WHERE account_id=$1', [a.accountId]);
    const c = await chat(), both = [await message(c), await message(c)];
    expect((await Promise.all(both.map((input) => applyInboundLifecycle(input)))).map((r) => r.routedTo).sort()).toEqual([agent.userId, null].sort());
    expect((await row(c)).assignee).toBe(agent.userId);
  });

  it('access removed between the choice and the write, or a failed check, leaves the chat to the rules', async () => {
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, agent.userId]);
    race.stale = new Set([agent.userId]);
    await expectRule();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    race.fail = true;
    await expectRule();
    expect(log.mock.calls).toEqual([['[contact-owner-route] rules decide', { accountId: a.accountId, code: expect.any(String) }]]);
  });

  describe('the setting', () => {
    const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
    const save = async (patch: Record<string, unknown>, user = admin) =>
      answer(await callRoute(putSettings, await signedRequest(user, 'PUT', '/api/inbox/settings', { timezone: 'Asia/Kolkata', working_hours: {}, ...patch })));
    const read = async () => (await answer(await callRoute(getSettings, await signedRequest(viewer, 'GET', '/api/inbox/settings')))).body;
    const stored = async () => (await q<{ on: boolean }>('SELECT route_to_contact_owner AS on FROM workspace_inbox_settings WHERE account_id=$1', [a.accountId]))[0].on;
    const audits = () => q("SELECT user_id::text AS actor,metadata FROM audit_logs WHERE account_id=$1 AND action='inbox.contact_owner_routing' ORDER BY created_at,id", [a.accountId]);

    it('admins change it, each change once in the audit log; absent keeps it; other values are refused', async () => {
      await setting(false);
      expect((await save({ route_to_contact_owner: true })).body).toMatchObject({ team_tools_available: true, settings: { route_to_contact_owner: true } });
      expect((await save({ away_message: 'x' })).body.settings.route_to_contact_owner).toBe(true);
      expect((await save({ route_to_contact_owner: true })).status).toBe(200);
      for (const bad of ['true', 1, null, {}])
        expect(await save({ route_to_contact_owner: bad })).toMatchObject({ status: 400, body: { code: 'invalid_route_to_contact_owner', error: expect.stringMatching(/owner/) } });
      for (const user of [agent, viewer]) expect((await save({ route_to_contact_owner: false }, user)).status).toBe(403);
      expect(await stored()).toBe(true);
      expect((await save({ route_to_contact_owner: false })).body.settings.route_to_contact_owner).toBe(false);
      expect(await audits()).toEqual([{ actor: admin.userId, metadata: { enabled: true } }, { actor: admin.userId, metadata: { enabled: false } }]);
    });

    it('with the switch off it is neither shown, checked nor changed', async () => {
      const before = (await audits()).length;
      vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', '');
      for (const body of [await read(), (await save({ route_to_contact_owner: false })).body, (await save({ route_to_contact_owner: 'x' })).body]) {
        expect(body).not.toHaveProperty('team_tools_available');
        expect(body.settings).not.toHaveProperty('route_to_contact_owner');
      }
      expect(await stored()).toBe(true);
      expect(await audits()).toHaveLength(before);
    });
  });
});
