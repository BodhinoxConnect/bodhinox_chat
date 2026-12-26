// v3.2-b: which chats a viewer, an agent, a team lead and an admin see under the three "What agents can see" settings, and
// that the list, its counts, search, the CRM read, live updates, a chat's file, its export and the new lead alert agree.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentLeaderboard } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { runExplore } from '@/lib/analytics/explore/engine';
import { computeInsight } from '@/lib/ai/insights/registry';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { setRouteHeader } from '@/lib/auth/route-header';
import type { AccountRole } from '@/lib/auth/roles';
import { AREAS } from '@/lib/auth/route-areas';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { loadDashboardOperations } from '@/lib/dashboard/operations';
import { encodeQuery } from '@/lib/data/transport';
import { disconnectDatabases, getAuthPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { listMemberStarts } from '@/lib/flows/member-start';
import { notifyInboundAlerts } from '@/lib/notifications/emit';
import { encodeEventCursor } from '@/lib/realtime/cursor';
import { mediaObjectUrl } from '@/lib/storage/client';
import { readableMediaObject } from '@/lib/storage/server';
import { updateTeam } from '@/lib/teams/teams';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { openChatForExport } from './chat-export';
import { listChatFiles, parseChatFilesQuery } from './chat-files';
import { listInboxConversations } from './conversation-list';
import { showCustomerTyping } from './customer-typing';
import { loadForwardContent } from './forward-source';
import { parseListQuery } from './inbox-filters';
import { conversationVisibleSql } from './inbox-scope';
import { listMuted, setMemberState } from './member-state';
import { searchInboxMessages } from './search';
import { listStars, parseStarsQuery } from './stars';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: true, remaining: 1, reset: Date.now() + 1000, limit: 30 }),
}));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: async () => undefined,
}));

type Setting = 'all' | 'assigned_or_team' | 'assigned';
const SETTINGS: Setting[] = ['all', 'assigned_or_team', 'assigned'];
/** agent and mate are members of team one, which `lead` leads; far is in team two, which `otherLead` leads and `lead` is a plain member of. */
type Who = 'owner' | 'admin' | 'viewer' | 'agent' | 'mate' | 'lead' | 'otherLead' | 'far';
/** The chats, by who has them; `web` is a website chat of mate, `second` a chat of mate on the other number. */
const CHATS = ['agent', 'mate', 'lead', 'far', 'nobody', 'web', 'second'] as const;
type Chat = (typeof CHATS)[number];
const TEAM_ONE: Chat[] = ['agent', 'lead', 'mate', 'nobody', 'second', 'web'];

describe.skipIf(!fixtureDatabaseUrls())('team leads and the chat setting, on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let a: string, teamOne: string, teamTwo: string, second: string;
  const users = {} as Record<Who, FixtureUser>;
  const chats = {} as Record<Chat, { id: string; contact: string; media: string }>;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  const setting = (value: Setting) => q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
    ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [a, value]);
  const ctx = (who: Who, role: AccountRole = users[who].role) => ({ accountId: a, userId: users[who].userId, role });
  const names = (ids: string[]) => CHATS.filter((name) => ids.includes(chats[name].id)).sort();
  const leads = (team: string, ids: string[]) => updateTeam({ accountId: a, userId: users.admin.userId, role: 'admin' }, team, { lead_ids: ids });

  async function addUser(role: FixtureRole): Promise<FixtureUser> {
    const userId = randomUUID(), email = `lead-${userId}@example.invalid`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Lead test','test-only-hash',now())", [userId, email]);
    await q('INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,$3)', [a, userId, role]);
    await q("INSERT INTO profiles(user_id,email,full_name,account_id,account_role) VALUES($1,$2,'Lead test',$3,$4)", [userId, email, a, role]);
    return { userId, email, role, context: { accountId: a, userId, role } };
  }
  /** As saving and giving a custom role does. */
  async function give(who: Who, access: CustomRole['access']) {
    const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access)
      VALUES(${a}::uuid,${`Role ${randomUUID().slice(0, 8)}`},'admin',${JSON.stringify(access)}::jsonb) RETURNING id::text AS id`;
    await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole: 'admin', access })},custom_role_id=${role.id}::uuid
      WHERE account_id=${a}::uuid AND user_id=${users[who].userId}::uuid`;
    clearSessionCacheForTests();
  }
  /** The rule itself, at any request role. */
  const visible = async (who: Who, role?: AccountRole) => names((await withTenant(ctx(who, role), (tx) =>
    tx.$queryRawUnsafe<{ id: string }[]>(`SELECT c.id::text AS id FROM conversations c WHERE ${conversationVisibleSql('c')}`))).map((row) => row.id));

  async function liveChats(who: Who): Promise<Chat[]> {
    await q('DELETE FROM outbox_events WHERE account_id=$1', [a]);
    const mark = randomUUID(), at = Date.now() - 2000;
    for (const [i, name] of CHATS.entries())
      await q("INSERT INTO outbox_events(account_id,event_type,payload,created_at) VALUES($1,'messages.INSERT',$2,$3)",
        [a, JSON.stringify({ table: 'messages', eventType: 'INSERT', new: { id: randomUUID(), conversation_id: chats[name].id }, old: {} }), new Date(at + i)]);
    await q("INSERT INTO outbox_events(account_id,event_type,payload,created_at) VALUES($1,'contacts.UPDATE',$2,$3)",
      [a, JSON.stringify({ table: 'contacts', eventType: 'UPDATE', new: { id: mark }, old: {} }), new Date(at + 100)]);
    const { GET } = await import('@/app/api/events/route');
    const cursor = encodeEventCursor({ at: new Date(at - 1000).toISOString(), id: '00000000-0000-0000-0000-000000000000' });
    const abort = new AbortController();
    const signed = await signedRequest(users[who], 'GET', `/api/events?tables=messages,contacts&cursor=${cursor}`);
    const response = await callRoute(() => GET(new Request(signed, { signal: abort.signal })), signed);
    const reader = response.body!.getReader();
    let output = '';
    try {
      while (!output.includes(mark)) {
        const item = await reader.read();
        if (item.done) break;
        output += new TextDecoder().decode(item.value);
      }
    } finally {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    }
    expect(output).toContain(mark);
    return CHATS.filter((name) => output.includes(chats[name].id)).sort();
  }
  async function crmChats(who: Who): Promise<Chat[]> {
    const { GET } = await import('@/app/api/crm/[resource]/route');
    const { url } = encodeQuery({ operation: 'select', filters: [], resource: 'conversations', projection: 'id' } as never);
    const request = await signedRequest(users[who], 'GET', url);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const body = await (await callRoute(GET as never, request, { resource: 'conversations' })).json();
    return names(body.data.map((row: { id: string }) => row.id));
  }
  async function api(who: Who, module: object, method: string, url: string, params = {}, body?: unknown) {
    const request = await signedRequest(users[who], method, url, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((module as Record<string, never>)[method], request, params);
    return { status: response.status, text: await response.text() };
  }
  /** Who is told that a new lead wrote, chat by chat. */
  async function alerted(): Promise<Record<string, Chat[]>> {
    await q("DELETE FROM notifications WHERE account_id=$1", [a]);
    for (const name of CHATS)
      await notifyInboundAlerts({ accountId: a, conversationId: chats[name].id, contactId: chats[name].contact, messageId: randomUUID(), isFirstInboundMessage: true });
    const rows = await q("SELECT user_id::text AS u, conversation_id::text AS c FROM notifications WHERE account_id=$1 AND type='new_lead'", [a]);
    return Object.fromEntries(Object.entries(users).map(([who, user]) => [who, names(rows.filter((row) => row.u === user.userId).map((row) => row.c))]));
  }
  async function everywhere(who: Who): Promise<Record<string, Chat[]>> {
    const reader = ctx(who);
    const list = await listInboxConversations(reader, parseListQuery(new URLSearchParams()));
    expect(list.counts?.total, `${who}: count`).toBe(list.conversations.length);
    const found = await withTenant(reader, (tx) => searchInboxMessages(tx, reader, { query: 'leadword', filters: {}, limit: 50 }));
    const open = async (work: (name: Chat) => Promise<boolean>) => {
      const seen: Chat[] = [];
      for (const name of CHATS) if (await work(name)) seen.push(name);
      return seen.sort();
    };
    return {
      list: names(list.conversations.map((row) => row.id)),
      search: CHATS.filter((name) => JSON.stringify(found).includes(chats[name].id)).sort(),
      crm: await crmChats(who),
      live: await liveChats(who),
      file: await open((name) => withTenant(reader, async (tx) => (await readableMediaObject(tx, reader as never, 'chat-media', chats[name].media)).length > 0)),
      export: await open((name) => withTenant(reader, (tx) => openChatForExport(tx, reader, chats[name].id)).then(() => true, () => false)),
      // The tools of a chat (A01, A02, A05). A star and a mute from before the chat was hidden stay stored, and are not listed.
      files: await open((name) => listChatFiles(reader, chats[name].id, parseChatFilesQuery(new URLSearchParams())!).then((page) => page.files.length > 0, () => false)),
      stars: names((await listStars(reader, parseStarsQuery(new URLSearchParams())!)).messages.map((row) => row.conversation_id)),
      muted: names(await listMuted(reader)),
      forward: await open(async (name) => loadForwardContent(reader, (await q('SELECT id::text AS id FROM messages WHERE conversation_id=$1', [chats[name].id]))[0].id).then(() => true, (error) => error.code !== 'not_found')),
      start: await open((name) => listMemberStarts(reader, chats[name].id).then(() => true, () => false)),
      typing: await open(async (name) => await showCustomerTyping(reader, chats[name].id) !== 'not_found'),
    };
  }
  const same = (chatsSeen: Chat[]) => Object.fromEntries(['list', 'search', 'crm', 'live', 'file', 'export', 'files', 'stars', 'muted', 'forward', 'start', 'typing'].map((key) => [key, [...chatsSeen].sort()]));

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'team-leads' });
    a = pair.a.accountId;
    Object.assign(users, pair.a.users);
    for (const who of ['mate', 'lead', 'otherLead', 'far'] as const) users[who] = await addUser('agent');
    const owner = users.owner.userId;
    await q('DELETE FROM conversations WHERE account_id=$1', [a]);
    second = await id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,$4,'enc','connected')", [a, owner, `pn-${randomUUID()}`, `waba-${randomUUID()}`]);
    const widget = await id('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3)', [a, 'Site', `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}`]);
    const holder: Record<Chat, Who | null> = { agent: 'agent', mate: 'mate', lead: 'lead', far: 'far', nobody: null, web: 'mate', second: 'mate' };
    for (const [i, name] of CHATS.entries()) {
      const contact = await id('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4)', [a, owner, `9100077${String(i).padStart(5, '0')}`, `Customer ${name}`]);
      const chat = await id(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,web_widget_id,assigned_agent_id,last_message_at,last_message_text)
        VALUES($1,$2,$3,$4,$5,$6,$7,now(),'x')`, [a, owner, contact, name === 'web' ? 'webchat' : 'whatsapp', name === 'web' ? null : name === 'second' ? second : pair.a.whatsappConfigId,
        name === 'web' ? widget : null, holder[name] && users[holder[name]].userId]);
      const media = `${a}/lead-${name}.jpg`;
      await q("INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size) VALUES($1,$2,'chat-media',$3,'image/jpeg',1)", [a, owner, media]);
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,status,message_id) VALUES($1,$2,'customer','image',$3,$4,'delivered',$5)`,
        [a, chat, `leadword ${name}`, mediaObjectUrl('chat-media', media), `wamid.${randomUUID()}`]);
      chats[name] = { id: chat, contact, media };
    }
    teamOne = await id("INSERT INTO teams(account_id,name) VALUES($1,'One')", [a]);
    teamTwo = await id("INSERT INTO teams(account_id,name) VALUES($1,'Two')", [a]);
    for (const [team, who] of [[teamOne, 'lead'], [teamOne, 'agent'], [teamOne, 'mate'], [teamTwo, 'otherLead'], [teamTwo, 'far'], [teamTwo, 'lead']] as const)
      await q('INSERT INTO team_members(account_id,team_id,user_id) VALUES($1,$2,$3)', [a, team, users[who].userId]);
    for (const user of Object.values(users)) {
      await q('INSERT INTO message_stars(account_id,user_id,message_id) SELECT account_id,$2,id FROM messages WHERE account_id=$1', [a, user.userId]);
      await q('INSERT INTO conversation_member_state(account_id,user_id,conversation_id,muted_at) SELECT account_id,$2,id,now() FROM conversations WHERE account_id=$1', [a, user.userId]);
    }
    for (const user of Object.values(users))
      await q("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'new_lead',true,false,false)", [a, user.userId]);
  }, 180_000);
  beforeEach(async () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    await q("UPDATE account_memberships SET custom_role_id=NULL,role='agent' WHERE account_id=$1 AND user_id=ANY($2::uuid[])", [a, [users.lead.userId, users.agent.userId]]);
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [a]);
    await leads(teamOne, [users.lead.userId]);
    await leads(teamTwo, [users.otherLead.userId]);
    clearSessionCacheForTests();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [Object.values(users).map((user) => user.userId)]).catch(() => undefined);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('answers one rule in every setting: own, team, other team and unassigned chats', async () => {
    const everything = [...CHATS];
    const expected: Record<Setting, Record<Who, Chat[]>> = {
      all: { owner: everything, admin: everything, viewer: everything, agent: everything, mate: everything, lead: everything, otherLead: everything, far: everything },
      assigned_or_team: { owner: everything, admin: everything, viewer: ['nobody'], agent: TEAM_ONE, mate: TEAM_ONE, lead: everything, otherLead: ['far', 'lead', 'nobody'], far: ['far', 'lead', 'nobody'] },
      // A lead mark counts for its own team only: `lead` does not see the chats of team two.
      assigned: { owner: everything, admin: everything, viewer: ['nobody'], agent: ['agent', 'nobody'], mate: ['mate', 'nobody', 'second', 'web'], lead: TEAM_ONE,
        otherLead: ['far', 'lead', 'nobody'], far: ['far', 'nobody'] },
    };
    for (const value of SETTINGS) {
      await setting(value);
      const told = await alerted();
      for (const who of Object.keys(users) as Who[]) {
        const chatsSeen = [...expected[value][who]].sort();
        expect(await everywhere(who), `${value}: ${who}`).toEqual(same(chatsSeen));
        expect(told[who], `${value}: ${who} is told`).toEqual(chatsSeen);
      }
    }
  });

  it('without a lead mark the two older settings answer the same', async () => {
    for (const value of ['all', 'assigned_or_team'] as const) {
      await setting(value);
      const before = await Promise.all((Object.keys(users) as Who[]).map((who) => visible(who)));
      await leads(teamOne, []);
      expect(await Promise.all((Object.keys(users) as Who[]).map((who) => visible(who)))).toEqual(before);
      await leads(teamOne, [users.lead.userId]);
    }
  });

  it('a lead limited to some numbers stays limited, website chats included', async () => {
    await setting('assigned');
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a, users.lead.userId]);
    await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [a, users.lead.userId, second]);
    expect(await everywhere('lead')).toEqual(same(['second']));
    expect((await alerted()).lead).toEqual(['second']);
    await q('UPDATE member_channel_scopes SET webchat=true WHERE account_id=$1', [a]);
    expect(await visible('lead')).toEqual(['second', 'web']);
  });

  it('follows the lead mark, the team and the stored role at the next read', async () => {
    await setting('assigned');
    expect(await visible('lead')).toEqual([...TEAM_ONE].sort());
    await leads(teamOne, []);
    expect(await everywhere('lead')).toEqual(same(['lead', 'nobody']));
    expect((await alerted()).lead).toEqual(['lead', 'nobody']);
    await leads(teamOne, [users.lead.userId]);
    // A lead who becomes a viewer leads nobody.
    await q("UPDATE account_memberships SET role='viewer' WHERE account_id=$1 AND user_id=$2", [a, users.lead.userId]);
    expect(await visible('lead', 'viewer')).toEqual(['lead', 'nobody']);
    await q("UPDATE account_memberships SET role='agent' WHERE account_id=$1 AND user_id=$2", [a, users.lead.userId]);
    // A team-mate who leaves the team takes their chats out of the lead's sight.
    await updateTeam({ accountId: a, userId: users.admin.userId, role: 'admin' }, teamOne, { member_ids: [users.lead.userId, users.agent.userId] });
    expect(await visible('lead')).toEqual(['agent', 'lead', 'nobody']);
    await updateTeam({ accountId: a, userId: users.admin.userId, role: 'admin' }, teamOne, { member_ids: [users.lead.userId, users.agent.userId, users.mate.userId] });
  });

  it('counts a custom role at its chats level, whatever the level of the area that asks', async () => {
    await setting('assigned');
    const manage = (chatsLevel: 'none' | 'viewer' | 'agent' | 'admin') => ({ ...Object.fromEntries(AREAS.map((area) => [area, 'admin'])), chats: chatsLevel }) as CustomRole['access'];
    for (const [level, chatsSeen] of [['agent', TEAM_ONE], ['viewer', ['lead', 'nobody']], ['none', []], ['admin', [...CHATS]]] as const) {
      await give('lead', manage(level));
      for (const role of ['admin', 'agent', 'viewer'] as const) expect(await visible('lead', role), `${level} asked as ${role}`).toEqual([...chatsSeen].sort());
    }
    // Not a lead: Manage elsewhere adds nothing.
    await give('agent', manage('agent'));
    expect(await visible('agent', 'admin')).toEqual(['agent', 'nobody']);
  });

  it('gives members only their own figures in the stricter setting, a lead the team\'s, in every report that names members', async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    for (const user of [...Object.values(users), null])
      await q(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,answered_by,started_at,accepted_at,ended_at,last_event_at)
        VALUES($1,$2,$3,'inbound','completed',$4,now(),now(),now(),now())`, [a, pair.a.whatsappConfigId, `wacid.lead.${randomUUID()}`, user?.userId ?? null]);
    const range = parseRange({ preset: '7d' }, 'UTC');
    const all = Object.values(users).map((user) => user.userId).sort();
    const of = (...who: Who[]) => who.map((name) => users[name].userId).sort();
    const named = async (who: Who) => {
      const reader = ctx(who);
      const { GET: team } = await import('@/app/api/analytics/team/route');
      const { GET: agents } = await import('@/app/api/analytics/agents/route');
      const get = async (handler: unknown, path: string) => {
        const request = await signedRequest(users[who], 'GET', path);
        const response = await callRoute(handler as never, request);
        return { status: response.status, body: await response.json() };
      };
      const report = (await get(team, '/api/analytics/team?preset=7d')).body;
      expect(report.previous.map((row: { userId: string }) => row.userId)).toEqual(report.members.map((row: { userId: string }) => row.userId));
      const found: string[] = report.members.map((row: { userId: string }) => row.userId).sort();
      for (const user of Object.values(users))
        expect((await get(team, `/api/analytics/team?preset=7d&member=${user.userId}`)).status, `${who} asks for a member`).toBe(found.includes(user.userId) ? 200 : 404);
      expect((await get(agents, '/api/analytics/agents?preset=7d')).body.agents.map((row: { userId: string }) => row.userId).sort()).toEqual(found);
      expect((await loadDashboardOperations(reader)).team.map((row) => row.id).sort()).toEqual(found);
      const { GET: calls } = await import('@/app/api/analytics/calls/route');
      const callsReport = (await get(calls, '/api/analytics/calls?preset=7d')).body;
      expect(callsReport.agentsLocked).toBe(false);
      // Every call counts in the totals; "answered by" names nobody the reader may not see, and no nameless rest.
      expect(callsReport.calls.totals.answered).toBe(Object.keys(users).length + 1);
      expect(callsReport.calls.agents.map((row: { userId: string | null }) => row.userId ?? 'nobody').sort())
        .toEqual([...found, ...(found.length === all.length ? ['nobody'] : [])].sort());
      const [card] = await withTenant(reader, (tx) => runExplore({ tx, accountId: a, role: reader.role, range, filters: {} } as never,
        [{ id: 'c1', measures: ['chats.new'], group: 'member', split: null, channel: null, outlook: false, where: [] }] as never));
      const holders = of('agent', 'mate', 'lead', 'far');
      const keys = JSON.stringify(card);
      for (const holder of holders) expect(keys.includes(holder), `${who}: chart`).toBe(found.includes(holder));
      // The AI insight runs on the worker, for the member who asked.
      const board = await withTenant({ accountId: a, role: 'owner' }, (tx) => agentLeaderboard(tx, a, range, reader), getWorkerPrisma());
      expect(board.map((row) => row.userId).sort()).toEqual(found);
      await withTenant({ accountId: a, role: 'owner' }, (tx) => computeInsight(tx, a, 'agent_workload', range, reader), getWorkerPrisma());
      return found;
    };
    for (const value of ['all', 'assigned_or_team'] as const) {
      await setting(value);
      for (const who of ['viewer', 'agent', 'lead'] as const) expect(await named(who), `${value}: ${who}`).toEqual(all);
    }
    await setting('assigned');
    expect(await named('viewer')).toEqual(of('viewer'));
    expect(await named('agent')).toEqual(of('agent'));
    expect(await named('lead')).toEqual(of('lead', 'agent', 'mate'));
    expect(await named('otherLead')).toEqual(of('otherLead', 'far', 'lead'));
    expect(await named('admin')).toEqual(all);
    expect(await named('owner')).toEqual(all);
  });

  it('gives the flow runs of a chat, and what is done to them, only with the chat', async () => {
    const flow = randomUUID(), from = randomUUID(), to = randomUUID(), run = randomUUID();
    const owner = users.owner.userId, { id: chat, contact } = chats.mate;
    const nodes = JSON.stringify([{ node_key: 'ask', node_type: 'collect_input', config: { prompt_text: 'Name?', var_key: 'name' } }]);
    await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id) VALUES($1,$2,$3,'Runs','draft','keyword','{}','ask')", [flow, a, owner]);
    for (const [version, number] of [[from, 1], [to, 2]] as const)
      await q(`INSERT INTO flow_versions(id,account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes)
        VALUES($1,$2,$3,$4,'keyword','{}','ask','{}','whatsapp',$5)`, [version, a, flow, number, nodes]);
    await q("UPDATE flows SET status='active',published_version_id=$2 WHERE id=$1", [flow, to]);
    const params = { id: flow, runId: run }, runs = `/api/flows/${flow}/runs`;
    const start = async (status: 'failed' | 'active') => {
      await q('DELETE FROM flow_runs WHERE flow_id=$1', [flow]);
      await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,flow_version_id,ended_at,end_reason,last_advanced_at,vars)
        VALUES($1,$2,$3,$4,$5,$6,$7,'ask',$8,$9,$10,now() - interval '1 hour','{"name":"run secret"}')`,
      [run, a, flow, owner, contact, chat, status, from, status === 'failed' ? new Date() : null, status === 'failed' ? 'send_text_failed' : null]);
      if (status === 'failed') await q(`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload) VALUES($1,$2,'error','ask','{"reason":"send_text_failed"}')`, [a, run]);
    };
    /** What each route lets the member do with the run. */
    const reach = async (who: Who) => {
      await start('failed');
      const list = await api(who, await import('@/app/api/flows/[id]/runs/route'), 'GET', runs, params);
      expect(list.status).toBe(200);
      const one = await api(who, await import('@/app/api/flows/[id]/runs/[runId]/route'), 'GET', `${runs}/${run}`, params);
      expect(list.text.includes('run secret')).toBe(one.text.includes('run secret'));
      const replay = await api(who, await import('@/app/api/flows/[id]/runs/[runId]/replay/route'), 'POST', `${runs}/${run}/replay`, params, {});
      await start('active');
      const migrate = await api(who, await import('@/app/api/flows/[id]/runs/migrate/route'), 'POST', `${runs}/migrate`, params, { from_version_id: from });
      const cancel = await api(who, await import('@/app/api/flows/[id]/runs/cancel/route'), 'POST', `${runs}/cancel`, params, { run_id: run });
      return { read: list.text.includes('run secret'), one: one.status, replay: replay.status, migrated: JSON.parse(migrate.text).migrated, cancelled: JSON.parse(cancel.text).cancelled };
    };
    // Only an admin may replay a run at all.
    const open = { read: true, one: 200, replay: 403, migrated: 1, cancelled: 1 }, closed = { read: false, one: 404, replay: 403, migrated: 0, cancelled: 0 };
    for (const value of ['all', 'assigned_or_team'] as const) {
      await setting(value);
      expect(await reach('agent'), value).toEqual(open);
    }
    await setting('assigned');
    for (const who of ['agent', 'otherLead'] as const) expect(await reach(who), who).toEqual(closed);
    for (const who of ['mate', 'lead'] as const) expect(await reach(who), who).toEqual(open);
    for (const who of ['admin', 'owner'] as const) expect(await reach(who), who).toEqual({ ...open, replay: 202 });
  });

  it('keeps the customer\'s message of a waiting automation to owners and admins in the stricter setting', async () => {
    const waiting = pair.a.ids.automation_pending_executions;
    const read = async (who: Who) => (await api(who, await import('@/app/api/crm/[resource]/route'), 'GET',
      encodeQuery({ operation: 'select', resource: 'automation_pending_executions', projection: 'id,context', filters: [] }).url, { resource: 'automation-pending-executions' })).text;
    // The message itself, or only the answers a flow collected in the chat.
    for (const context of [{ message_text: 'customer secret' }, { conversation_id: chats.mate.id, vars: { name: 'customer secret' } }]) {
      await q('UPDATE automation_pending_executions SET context=$2::jsonb WHERE id=$1', [waiting, JSON.stringify(context)]);
      for (const value of ['all', 'assigned_or_team'] as const) {
        await setting(value);
        expect(await read('agent'), value).toContain('customer secret');
      }
      await setting('assigned');
      for (const who of ['agent', 'viewer', 'lead'] as const) expect(await read(who), who).not.toContain(waiting);
      for (const who of ['admin', 'owner'] as const) expect(await read(who), who).toContain('customer secret');
    }
    // One that quotes nobody stays in the list.
    await q(`UPDATE automation_pending_executions SET context='{}' WHERE id=$1`, [waiting]);
    expect(await read('agent')).toContain(waiting);
  });

  it('opens a chat file kept at Meta only with the chat', async () => {
    // A visible one goes on to Meta, which this test does not reach.
    vi.stubGlobal('fetch', async () => { throw new Error('no outside call in this test'); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = await q('SELECT id,media_url FROM messages WHERE account_id=$1', [a]);
    try {
      for (const name of CHATS) await q('UPDATE messages SET media_url=$2 WHERE conversation_id=$1', [chats[name].id, `/api/whatsapp/media/77${CHATS.indexOf(name)}`]);
      const opened = async (who: Who) => {
        const seen: Chat[] = [];
        for (const [i, name] of CHATS.entries())
          if ((await api(who, await import('@/app/api/whatsapp/media/[mediaId]/route'), 'GET', `/api/whatsapp/media/77${i}`, { mediaId: `77${i}` })).status !== 404) seen.push(name);
        return seen.sort();
      };
      await setting('all');
      expect(await opened('agent')).toEqual([...CHATS].sort());
      await setting('assigned');
      expect(await opened('agent')).toEqual(['agent', 'nobody']);
      expect(await opened('lead')).toEqual([...TEAM_ONE].sort());
      expect(await opened('admin')).toEqual([...CHATS].sort());
    } finally {
      for (const row of before) await q('UPDATE messages SET media_url=$2 WHERE id=$1', [row.id, row.media_url]);
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('a lead who sees masked numbers sees them masked in the chats of the team too', async () => {
    await setting('assigned');
    const numbers = async () => {
      const list = await listInboxConversations(ctx('lead'), parseListQuery(new URLSearchParams()));
      expect(names(list.conversations.map((row) => row.id))).toEqual([...TEAM_ONE].sort());
      return JSON.stringify(list).match(/9100077\d{5}/g) ?? [];
    };
    expect((await numbers()).length).toBeGreaterThanOrEqual(TEAM_ONE.length);
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a, users.lead.userId]);
    try {
      expect(await numbers()).toEqual([]);
    } finally {
      await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [a, users.lead.userId]);
    }
  });

  it('never reaches another workspace', async () => {
    await setting('assigned');
    await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned'", [pair.b.accountId]);
    const seen = await withTenant({ accountId: pair.b.accountId, userId: users.lead.userId, role: 'agent' }, (tx) =>
      tx.$queryRawUnsafe<{ account_id: string }[]>(`SELECT c.account_id::text AS account_id FROM conversations c WHERE ${conversationVisibleSql('c')}`));
    // Workspace B has one chat, unassigned: that one, and none of A's.
    expect(seen.map((row) => row.account_id)).toEqual([pair.b.accountId]);
  });
});
