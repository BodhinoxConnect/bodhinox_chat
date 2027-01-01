// What follows a member's channel access beside the inbox and WhatsApp campaign sending (number-access.integration.test.ts):
// Instagram campaigns, starting automations by hand, adding to a sequence, reading a campaign and the figures of a number.
// On PostgreSQL through the real routes, sessions, roles and row-level security.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

import { setRouteHeader } from '@/lib/auth/route-header';
import { encodeQuery } from '@/lib/data/transport';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { compileSelect } from '@/lib/repositories/query';
import { sequenceSubscriptions } from '@/lib/sequences/subscriptions';
import { encrypt } from '@/lib/whatsapp/encryption';
import { ALREADY_PAID_SKIP_CODE, FORM_COMPLETED_SKIP_CODE } from '@/lib/whatsapp/send-refusal-codes';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const seed = String(Date.now()).slice(-6);
const INSTAGRAM = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
};
const SWITCHES = ['CAMPAIGN_MULTI_NUMBER_ENABLED', 'CAMPAIGN_AB_TEST_ENABLED', 'CAMPAIGN_ORGANISE_ENABLED', 'CAMPAIGN_PAYMENT_RESULTS_ENABLED', 'CAMPAIGN_COST_CAP_ENABLED', 'AUDIENCE_TOOLS_ENABLED', 'TEMPLATE_ORGANISE_ENABLED',
  'CAMPAIGN_HELD_ENABLED', 'CAMPAIGN_REPORTS_ENABLED', 'CLICK_DETAILS_ENABLED', 'SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'CONTACT_BULK_SEQUENCE_ENABLED', 'INBOX_START_AUTOMATION_ENABLED'];

describe.skipIf(!fixtureDatabaseUrls())('the channel access of a member, on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  /** A is the default number; X and Y are Instagram accounts. */
  let A = '', B = '', X = '', Y = '';
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser;
  let people = 0;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const account = () => pair.a.accountId;

  /** Limits the agent to these numbers and Instagram accounts. */
  const only = async (...channels: string[]) => {
    await free();
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [account(), agent.userId]);
    for (const id of channels) await q(`INSERT INTO member_channel_grants(account_id,user_id,${id === A || id === B ? 'whatsapp_config_id' : 'instagram_account_id'}) VALUES($1,$2,$3)`, [account(), agent.userId, id]);
  };
  const free = () => q('DELETE FROM member_channel_scopes WHERE account_id=$1', [account()]);

  const routes: Record<string, () => Promise<Record<string, unknown>>> = {
    '/api/broadcasts/instagram': () => import('@/app/api/broadcasts/instagram/route'),
    '/api/broadcasts/instagram/estimate': () => import('@/app/api/broadcasts/instagram/estimate/route'),
    '/api/whatsapp/broadcast/ID/resume': () => import('@/app/api/whatsapp/broadcast/[id]/resume/route'),
    '/api/whatsapp/broadcast/ID/reconcile': () => import('@/app/api/whatsapp/broadcast/[id]/reconcile/route'),
    '/api/automations/engine': () => import('@/app/api/automations/engine/route'),
    '/api/sequences/ID': () => import('@/app/api/sequences/[id]/route'),
    '/api/sequences/ID/subscribers': () => import('@/app/api/sequences/[id]/subscribers/route'),
    '/api/contacts/bulk': () => import('@/app/api/contacts/bulk/route'),
    '/api/conversations/ID/start': () => import('@/app/api/conversations/[id]/start/route'),
    '/api/broadcasts/ID/fallback': () => import('@/app/api/broadcasts/[id]/fallback/route'),
    '/api/broadcasts/ID/ab-results': () => import('@/app/api/broadcasts/[id]/ab-results/route'),
    '/api/broadcasts/ID/retries': () => import('@/app/api/broadcasts/[id]/retries/route'),
    '/api/broadcasts/ID/cost-cap': () => import('@/app/api/broadcasts/[id]/cost-cap/route'),
    '/api/broadcasts/ID/numbers': () => import('@/app/api/broadcasts/[id]/numbers/route'),
    '/api/broadcasts/ID/orders': () => import('@/app/api/broadcasts/[id]/orders/route'),
    '/api/broadcasts/ID/payment-groups': () => import('@/app/api/broadcasts/[id]/payment-groups/route'),
    '/api/broadcasts/ID/held': () => import('@/app/api/broadcasts/[id]/held/route'),
    '/api/broadcasts/ID/button-clicks': () => import('@/app/api/broadcasts/[id]/button-clicks/route'),
    '/api/analytics/campaign-details': () => import('@/app/api/analytics/campaign-details/route'),
    '/api/broadcasts/ID/segment': () => import('@/app/api/broadcasts/[id]/segment/route'),
    '/api/broadcasts/ID/pause': () => import('@/app/api/broadcasts/[id]/pause/route'),
    '/api/broadcasts/ID/cancel-remaining': () => import('@/app/api/broadcasts/[id]/cancel-remaining/route'),
    '/api/broadcasts/ID/schedule': () => import('@/app/api/broadcasts/[id]/schedule/route'),
    '/api/broadcasts/ID/archive': () => import('@/app/api/broadcasts/[id]/archive/route'),
    '/api/broadcasts/ID/labels': () => import('@/app/api/broadcasts/[id]/labels/route'),
    '/api/broadcasts/estimate': () => import('@/app/api/broadcasts/estimate/route'),
    '/api/broadcasts/sales': () => import('@/app/api/broadcasts/sales/route'),
    '/api/broadcasts/organise': () => import('@/app/api/broadcasts/organise/route'),
    '/api/audience/retarget-options': () => import('@/app/api/audience/retarget-options/route'),
    '/api/dashboard/operations': () => import('@/app/api/dashboard/operations/route'),
    '/api/whatsapp/templates/sent': () => import('@/app/api/whatsapp/templates/sent/route'),
    '/api/analytics/explore': () => import('@/app/api/analytics/explore/route'),
    '/api/whatsapp/health': () => import('@/app/api/whatsapp/health/route'),
    '/api/v1/broadcasts/ID': () => import('@/app/api/v1/broadcasts/[id]/route'),
  };
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
  const call = async (user: FixtureUser, method: string, path: string, body?: unknown, id = '') => {
    const [name] = path.split('?');
    const request = await signedRequest(user, method, path.replace('ID', id), body);
    setRouteHeader(request.headers, name.replace('ID', id));
    return answer(await callRoute((await routes[name]())[method] as never, request, { id }));
  };
  /** What the pages read through the data API. */
  const read = async (user: FixtureUser, resource: string, filter?: [string, string], sort?: string) => {
    const { url } = encodeQuery({ resource, operation: 'select', filters: filter ? [{ field: filter[0], op: 'eq', value: filter[1] }] : [], ...(sort && { orders: [{ field: sort, ascending: false }] }) });
    const path = url.split('?')[0];
    const request = await signedRequest(user, 'GET', url);
    setRouteHeader(request.headers, path);
    const { GET } = await import('@/app/api/crm/[resource]/route');
    const { status, body } = await answer(await callRoute(GET as never, request, { resource: path.split('/').at(-1)! }));
    expect(status, JSON.stringify(body)).toBe(200);
    return body.data as Record<string, unknown>[];
  };

  /** A person with a chat on each of these channels; the last one is the newest. */
  const person = async (channels: string[], tag?: string) => {
    const phone = `+9198${seed}${String(people++).padStart(2, '0')}`;
    const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$3) RETURNING id::text', [account(), owner.userId, phone]);
    const chats: string[] = [];
    for (const [i, channel] of channels.entries()) {
      const wa = channel === A || channel === B;
      const [chat] = await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,${wa ? 'whatsapp_config_id' : 'instagram_account_id'},last_message_at)
        VALUES($1,$2,$3,$4,$5,now()-$6*interval '1 minute') RETURNING id::text`, [account(), owner.userId, id, wa ? 'whatsapp' : 'instagram', channel, 60 - i]);
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
        VALUES($1,$2,'customer','text','hi',now()-$3*interval '1 minute')`, [account(), chat.id, 60 - i]);
      chats.push(chat.id);
    }
    if (tag) await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [account(), id, tag]);
    return { id: id as string, chats };
  };
  const newTag = async () => (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [account(), owner.userId, randomUUID()]))[0].id as string;

  /** A campaign as it is stored, with people on these numbers. */
  const campaign = async (number: string | null, numbers: string[] = [], over: { status?: string; channel?: string; chats?: string[] } = {}) => {
    const [{ id }] = await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,status,total_recipients,channel,whatsapp_config_id,number_mode,message_text)
      VALUES($1,$2,$3,'welcome','en',$4,2,$5,$6,$7,$8) RETURNING id::text`,
    [account(), owner.userId, `Sale ${randomUUID()}`, over.status ?? 'sent', over.channel ?? 'whatsapp', number, numbers.length ? 'split' : null, over.channel === 'instagram' ? 'hi' : null]);
    const chats = over.chats ?? [];
    for (let i = 0; i < Math.max(2, numbers.length, chats.length); i++) {
      const { id: contact } = await person([]);
      await q('INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,whatsapp_config_id,conversation_id) VALUES($1,$2,$3,$4,$5,$6)',
        [account(), id, contact, over.status === 'sending' || over.status === 'paused' ? 'pending' : 'sent', numbers.length ? numbers[i % numbers.length] : null, chats[i] ?? null]);
    }
    return id as string;
  };

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'member-channels' });
    ({ owner, admin, agent } = pair.a.users);
    for (const table of ['broadcasts', 'whatsapp_config', 'instagram_accounts']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [account()]);
    const number = async (name: string, standard: boolean) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,
        display_name,display_phone_number,quality_rating,messaging_limit_tier)
      VALUES($1,$2,$3,$4,$5,'connected',$6,$7,$8,'GREEN','TIER_1K') RETURNING id::text`,
    [account(), owner.userId, `${name}-${account()}`, `waba-${account()}`, encrypt('test-only-token'), standard, `Shop ${name}`, `9190000000${standard ? 1 : 2}`]))[0].id;
    [A, B] = [await number('A', true), await number('B', false)];
    const profile = async (name: string) => (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id,status)
      VALUES($1,$2,$3,$4,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$5,'active') RETURNING id::text`,
    [account(), `7${name === 'x' ? 1 : 2}${seed}`, `shop_${name}_${seed}`, encrypt('test-only-ig-token'), owner.userId]))[0].id;
    [X, Y] = [await profile('x'), await profile('y')];
  }, 180_000);
  beforeEach(() => {
    for (const [name, value] of [...Object.entries(INSTAGRAM), ...SWITCHES.map((name) => [name, 'true'])]) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ display_phone_number: '+91 90000 00001', quality_rating: 'GREEN', whatsapp_business_manager_messaging_limit: 'TIER_1K' })));
  });
  afterEach(async () => {
    vi.unstubAllEnvs(); vi.unstubAllGlobals();
    await setCustomRole(agent, null);
    await free();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('Instagram campaigns', () => {
    let tag = '', onX = '', onY = '', both: { id: string; chats: string[] };
    const audience = () => ({ type: 'tags', tagIds: [tag] });
    const count = async (user: FixtureUser) => (await call(user, 'POST', '/api/broadcasts/instagram/estimate', { audience: audience() })).body;
    const create = (user: FixtureUser) => call(user, 'POST', '/api/broadcasts/instagram', { name: `IG ${randomUUID()}`, text: 'Hello', audience: audience() });
    const chatsOf = async (id: string) => (await q('SELECT conversation_id::text AS id FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY 1', [id])).map((row) => row.id);
    beforeAll(async () => {
      tag = await newTag();
      onX = (await person([X], tag)).chats[0];
      onY = (await person([Y], tag)).chats[0];
      both = await person([X, Y], tag);
    });

    it('count and reach people in chats of the accounts the member may use', async () => {
      await only(X);
      expect(await count(agent)).toEqual({ onInstagram: 2, eligible: 2 });
      const made = await create(agent);
      expect(made).toMatchObject({ status: 202, body: { recipients: 2 } });
      expect(await chatsOf(made.body.id), 'the older chat, on their account').toEqual([onX, both.chats[0]].sort());
      await only(A);
      expect(await count(agent)).toEqual({ onInstagram: 0, eligible: 0 });
      expect((await create(agent)).status).toBe(400);
    });

    it('are as before for owners, admins and members without a limit', async () => {
      for (const user of [owner, admin, agent]) {
        expect(await count(user)).toEqual({ onInstagram: 3, eligible: 3 });
        const made = await create(user);
        expect(await chatsOf(made.body.id)).toEqual([onX, onY, both.chats[1]].sort());
      }
    });

    it('judge a custom role by its level in Chats', async () => {
      await only(X);
      await setCustomRole(agent, { base: 'agent', access: { campaigns: 'admin' } });
      expect(await count(agent)).toEqual({ onInstagram: 2, eligible: 2 });
      await setCustomRole(agent, { base: 'admin', access: { campaigns: 'agent', chats: 'admin' } });
      expect(await count(agent)).toEqual({ onInstagram: 3, eligible: 3 });
    });

    it('go on and are tried again with access to every account that would send; pausing and stopping stay possible', async () => {
      const paused = () => campaign(null, [], { status: 'paused', channel: 'instagram', chats: [onX, onY] });
      const id = await paused();
      const resume = (user: FixtureUser, scope = 'pending') => call(user, 'POST', '/api/whatsapp/broadcast/ID/resume', { scope }, id);
      await only(X);
      expect(await resume(agent)).toMatchObject({ status: 403, body: { code: 'instagram_not_allowed' } });
      expect((await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status).toBe('paused');
      await q("UPDATE broadcasts SET status='failed' WHERE id=$1", [id]);
      await q("UPDATE broadcast_recipients SET status='failed' WHERE broadcast_id=$1", [id]);
      expect(await resume(agent, 'failed')).toMatchObject({ status: 403, body: { code: 'instagram_not_allowed' } });
      // Only the people on their own account are left: a person who completed the form or paid is never sent to again.
      for (const code of [FORM_COMPLETED_SKIP_CODE, ALREADY_PAID_SKIP_CODE]) {
        await q('UPDATE broadcast_recipients SET error_code=$3 WHERE broadcast_id=$1 AND conversation_id=$2', [id, onY, code]);
        expect((await resume(agent, 'failed')).status, String(code)).toBe(202);
      }
      const accounts = async () => (await q("SELECT payload->'allowedAccounts' AS ids FROM jobs WHERE status='pending' AND payload->>'broadcastId'=$1 AND payload->>'scope'='failed' ORDER BY created_at DESC LIMIT 1", [id]))[0].ids;
      expect(await accounts(), 'the job keeps to them as well').toEqual([X]);
      await free();
      expect((await resume(agent, 'failed')).status).toBe(202);
      expect(await accounts(), 'no limit, no list').toBeNull();
      await only(X);
      for (const [action, status] of [['pause', 'sending'], ['cancel-remaining', 'paused']]) {
        const other = await paused();
        await q('UPDATE broadcasts SET status=$2 WHERE id=$1', [other, status]);
        expect((await call(agent, 'POST', `/api/broadcasts/ID/${action}`, {}, other)).status, action).toBe(200);
      }
      await only(X, Y);
      for (const user of [agent, owner, admin]) {
        const other = await paused();
        expect((await call(user, 'POST', '/api/whatsapp/broadcast/ID/resume', { scope: 'pending' }, other)).status).toBe(202);
      }
    });
  });

  describe('automations started through POST /api/automations/engine', () => {
    let rule = '';
    const runs = async (contact: string) => (await q('SELECT count(*)::int AS n FROM automation_logs WHERE automation_id=$1 AND contact_id=$2', [rule, contact]))[0].n;
    const fire = async (user: FixtureUser, contact: string | null, chat?: string) => {
      const answered = await call(user, 'POST', '/api/automations/engine', { trigger_type: 'new_message_received', contact_id: contact, context: { message_text: 'hi', ...(chat && { conversation_id: chat }) } });
      expect(answered, 'the same answer always').toEqual({ status: 200, body: { ok: true } });
    };
    beforeAll(async () => {
      rule = (await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active) VALUES($1,$2,'Rule','new_message_received','{}',true) RETURNING id::text`, [account(), owner.userId]))[0].id;
      await q(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'update_contact_field',$3,0)`, [account(), rule, { field: 'company', value: 'ran' }]);
    });

    it('run for a contact and a chat the member can see', async () => {
      await only(A);
      const seen = await person([A]), hidden = await person([B]), mixed = await person([A, B]);
      await fire(agent, seen.id, seen.chats[0]);
      await fire(agent, seen.id);
      expect(await runs(seen.id)).toBe(2);
      await fire(agent, hidden.id, hidden.chats[0]);
      await fire(agent, hidden.id);
      await fire(agent, hidden.id, seen.chats[0]);
      await fire(agent, hidden.id, 'not-an-id');
      expect(await runs(hidden.id)).toBe(0);
      await fire(agent, mixed.id);
      await fire(agent, mixed.id, mixed.chats[0]);
      expect(await runs(mixed.id), 'one of their chats is on another number').toBe(0);
    });

    it('are as before for owners, admins and members without a limit', async () => {
      const someone = await person([A, B]), nobody = await person([]);
      for (const user of [owner, admin, agent]) await fire(user, someone.id, someone.chats[1]);
      expect(await runs(someone.id)).toBe(3);
      await only(A);
      await fire(agent, nobody.id);
      expect(await runs(nobody.id), 'a contact without chats').toBe(1);
    });

    it('follow the visibility of chats too: with "assigned or team" nothing runs for the chat of a colleague in no team of theirs', async () => {
      const theirs = await person([A]), open = await person([A]);
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [theirs.chats[0], admin.userId]);
      const visibility = (value: string) => q(`INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,$2)
        ON CONFLICT (account_id) DO UPDATE SET agent_visibility=EXCLUDED.agent_visibility`, [account(), value]);
      await visibility('assigned_or_team');
      try {
        await fire(agent, theirs.id, theirs.chats[0]);
        expect(await runs(theirs.id)).toBe(0);
        await fire(agent, open.id, open.chats[0]);
        await fire(owner, theirs.id, theirs.chats[0]);
        expect([await runs(open.id), await runs(theirs.id)]).toEqual([1, 1]);
      } finally {
        await visibility('all');
      }
    });
  });

  describe('adding somebody to a sequence by hand', () => {
    const sequence = async (channel: 'whatsapp' | 'instagram') =>
      (await q("INSERT INTO sequences(account_id,name,channel,status) VALUES($1,$2,$3,'active') RETURNING id::text", [account(), randomUUID(), channel]))[0].id as string;
    const change = (user: FixtureUser, id: string, action: string, contact: string) => call(user, 'POST', '/api/sequences/ID/subscribers', { action, contact_id: contact }, id);
    const REFUSED = { status: 403, body: { code: 'forbidden' } };

    it('needs access to the chat the sequence would write in; removing does not', async () => {
      const wa = await sequence('whatsapp'), ig = await sequence('instagram');
      const newestB = await person([X, A, B]), newestA = await person([B, A, Y]), nobody = await person([]);
      await only(A, X);
      expect(await change(agent, wa, 'subscribe', newestB.id)).toMatchObject(REFUSED);
      expect(await change(agent, wa, 'subscribe', newestA.id)).toEqual({ status: 200, body: { status: 'subscribed' } });
      expect(await change(agent, ig, 'subscribe', newestA.id)).toMatchObject(REFUSED);
      expect(await change(agent, ig, 'subscribe', newestB.id)).toEqual({ status: 200, body: { status: 'subscribed' } });
      // Without a chat the sequence writes to nobody.
      expect(await change(agent, wa, 'subscribe', nobody.id)).toEqual({ status: 200, body: { status: 'subscribed' } });
      expect((await q('SELECT count(*)::int AS n FROM sequence_subscriptions WHERE contact_id=$1 AND sequence_id=$2', [newestB.id, wa]))[0].n).toBe(0);
      expect(await change(owner, wa, 'subscribe', newestB.id)).toEqual({ status: 200, body: { status: 'subscribed' } });
      expect(await change(agent, wa, 'unsubscribe', newestB.id)).toEqual({ status: 200, body: { status: 'unsubscribed' } });
    });

    it('many at once: the same people are left out, already in the count', async () => {
      const people = [await person([X, A, B]), await person([B, A, Y]), await person([])].map((one) => one.id);
      const add = (user: FixtureUser, sequenceId: string, preview: boolean) => call(user, 'POST', '/api/contacts/bulk',
        { scope: { contactIds: people }, action: { type: 'add_to_sequence', sequenceId, ...(preview && { preview }) }, expected: people.length });
      const inside = async (id: string) => (await q('SELECT contact_id::text AS id FROM sequence_subscriptions WHERE sequence_id=$1', [id])).map((row) => row.id).sort();
      const [wa, ig] = [await sequence('whatsapp'), await sequence('instagram')];
      await only(A, X);
      // On Instagram the person without a chat cannot be reached at all.
      for (const [id, changed, no_address, joined] of [[wa, 2, 0, [people[1], people[2]]], [ig, 1, 1, [people[0]]]] as const) {
        for (const preview of [true, false]) expect(await add(agent, id, preview)).toMatchObject({ status: 200, body: { matched: 3, changed, left_out: { no_access: 1, no_address } } });
        expect(await inside(id)).toEqual([...joined].sort());
      }
      await free();
      for (const user of [owner, admin, agent]) expect((await add(user, await sequence('whatsapp'), false)).body).toMatchObject({ changed: 3, left_out: { no_access: 0 } });
    });

    it('from a chat: a sequence that would write in another chat is not offered and not started', async () => {
      const wa = await sequence('whatsapp');
      const start = (user: FixtureUser, chat: string) => call(user, 'POST', '/api/conversations/ID/start', { kind: 'sequence', id: wa, request_id: randomUUID() }, chat);
      const offered = async (user: FixtureUser, chat: string) => (await call(user, 'GET', '/api/conversations/ID/start', undefined, chat)).body.sequences.some((one: { id: string }) => one.id === wa);
      const elsewhere = (await person([A, B])).chats[0], here = (await person([B, A])).chats[1];
      await only(A);
      expect([await offered(agent, elsewhere), (await start(agent, elsewhere)).status]).toEqual([false, 403]);
      expect((await q("SELECT count(*)::int AS n FROM jobs WHERE type='flow.member_start' AND payload->>'conversationId'=$1", [elsewhere]))[0].n).toBe(0);
      expect([await offered(agent, here), (await start(agent, here)).status]).toEqual([true, 202]);
      expect([await offered(owner, elsewhere), (await start(owner, elsewhere)).status]).toEqual([true, 202]);
    });

    it('with people in it, a sequence keeps its channel for a member with a list', async () => {
      const move = async (user: FixtureUser, id: string, channel: string) => {
        const { status, body } = await call(user, 'PATCH', '/api/sequences/ID', { channel }, id);
        return [status, body.code ?? body.sequence.channel];
      };
      for (const [from, to] of [['whatsapp', 'instagram'], ['instagram', 'whatsapp']] as const) {
        const [id, empty] = [await sequence(from), await sequence(from)];
        await only(A, X);
        expect((await change(agent, id, 'subscribe', (await person([])).id)).status).toBe(200);
        expect(await move(agent, id, to)).toEqual([403, 'forbidden']);
        expect((await q('SELECT channel FROM sequences WHERE id=$1', [id]))[0].channel).toBe(from);
        expect((await call(agent, 'PATCH', '/api/sequences/ID', { name: 'Renamed', channel: from }, id)).status).toBe(200);
        expect(await move(agent, empty, to)).toEqual([200, to]);
        await free();
        expect(await move(agent, id, to)).toEqual([200, to]);
        expect(await move(owner, id, from)).toEqual([200, from]);
      }
    });

    it('joining waits for a change of the channel and is checked for the new one', async () => {
      const wa = await sequence('whatsapp'), one = await person([A, Y]);
      await only(A);
      const db = await fixtureOwnerPool().connect();
      try {
        await db.query('BEGIN');
        await db.query("UPDATE sequences SET channel='instagram' WHERE id=$1", [wa]);
        const joining = change(agent, wa, 'subscribe', one.id);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await db.query('COMMIT');
        expect(await joining).toMatchObject(REFUSED);
      } finally {
        await db.query('ROLLBACK');
        db.release();
      }
    });

    it('is as before for owners, admins, members without a limit and automations', async () => {
      const wa = await sequence('whatsapp');
      for (const user of [owner, admin, agent]) expect((await change(user, wa, 'subscribe', (await person([A, B])).id)).body).toEqual({ status: 'subscribed' });
      await only(A);
      expect(await sequenceSubscriptions.subscribe(account(), (await person([B])).id, wa)).toBe('subscribed');
    });
  });

  describe('reading a campaign', () => {
    let onA = '', onB = '', split = '';
    const BACKUP = JSON.stringify({ steps: [{ channel: 'email', subject: 'Sale', text: 'Hello', values: {} }], on_marketing_limit: false, marketing: false });
    beforeAll(async () => {
      [onA, onB, split] = [await campaign(A), await campaign(B), await campaign(A, [A, B])];
      for (const id of [onA, onB, split]) {
        await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language) VALUES($1,$2,0,'welcome','en'),($1,$2,1,'welcome','en')`, [account(), id]);
        await q("INSERT INTO broadcast_labels(account_id,broadcast_id,name) VALUES($1,$2,'Eid')", [account(), id]);
        await q('UPDATE broadcasts SET fallback_rule=$2::jsonb, fallback_max=10 WHERE id=$1', [id, BACKUP]);
      }
    });
    const reads: [string, string, unknown?][] = [
      ['GET', '/api/broadcasts/ID/ab-results'], ['GET', '/api/broadcasts/ID/retries'], ['GET', '/api/broadcasts/ID/cost-cap'], ['GET', '/api/broadcasts/ID/numbers'],
      ['GET', '/api/broadcasts/ID/orders'], ['GET', '/api/broadcasts/ID/payment-groups'], ['GET', '/api/broadcasts/ID/payment-groups?group=paid'],
      ['GET', '/api/whatsapp/broadcast/ID/reconcile'], ['POST', '/api/broadcasts/ID/segment', { result: 'failed' }],
      ['GET', '/api/broadcasts/estimate?broadcastId=ID'], ['GET', '/api/audience/retarget-options?broadcastId=ID'],
      ['GET', '/api/broadcasts/ID/held'], ['GET', '/api/broadcasts/ID/fallback'], ['GET', '/api/broadcasts/ID/button-clicks'], ['GET', '/api/analytics/campaign-details?campaignId=ID'],
    ];

    it('answers like an unknown campaign unless all its numbers are theirs', async () => {
      const unknown = randomUUID();
      const wrong: string[] = [];
      for (const [method, path, body] of reads) {
        await only(A);
        const missing = await call(agent, method, path, body, unknown);
        expect(missing.status, path).toBe(404);
        for (const [name, id] of Object.entries({ onB, split }))
          if (JSON.stringify(await call(agent, method, path, body, id)) !== JSON.stringify(missing)) wrong.push(`${path} ${name}`);
        expect((await call(agent, method, path, body, onA)).status, path).toBeLessThan(300);
        await only(A, B);
        expect((await call(agent, method, path, body, split)).status, path).toBeLessThan(300);
        await free();
        for (const user of [owner, admin, agent]) expect((await call(user, method, path, body, onB)).status, path).toBeLessThan(300);
      }
      expect(wrong).toEqual([]);
    });

    it('the campaign page, its people and the list hold the same campaigns', async () => {
      const seen = async (user: FixtureUser) => {
        const listed = (await read(user, 'broadcasts')).map((row) => row.id).filter((id) => [onA, onB, split].includes(id as string));
        for (const id of [onA, onB, split]) {
          expect((await read(user, 'broadcasts', ['id', id])).length, 'by itself').toBe(listed.includes(id) ? 1 : 0);
          expect((await read(user, 'broadcast_recipients', ['broadcast_id', id])).length, 'its people').toBe(listed.includes(id) ? 2 : 0);
        }
        return listed.sort();
      };
      for (const user of [owner, admin, agent]) expect(await seen(user)).toEqual([onA, onB, split].sort());
      await only(A);
      expect(await seen(agent)).toEqual([onA]);
      await only(B);
      expect(await seen(agent)).toEqual([onB]);
      await setCustomRole(agent, { base: 'agent', access: { campaigns: 'admin' } });
      expect(await seen(agent)).toEqual([onB]);
      await setCustomRole(agent, { base: 'admin', access: { campaigns: 'agent', chats: 'admin' } });
      expect(await seen(agent)).toEqual([onA, onB, split].sort());
    });

    it('a campaign with several numbers goes by every person in it, also one on the campaign\'s own number', async () => {
      const mixed = await campaign(B, [A, A]);
      await only(A);
      expect(await read(agent, 'broadcasts', ['id', mixed]), 'everybody moved away from its own number').toHaveLength(1);
      await q('UPDATE broadcast_recipients SET whatsapp_config_id=NULL WHERE id=(SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 LIMIT 1)', [mixed]);
      expect(await read(agent, 'broadcasts', ['id', mixed])).toHaveLength(0);
      await only(A, B);
      expect(await read(agent, 'broadcasts', ['id', mixed])).toHaveLength(1);
    });

    it('an Instagram campaign over two accounts is shown with access to one of them', async () => {
      const chats = [(await person([X])).chats[0], (await person([Y])).chats[0]];
      const both = await campaign(null, [], { channel: 'instagram', chats }), other = await campaign(null, [], { channel: 'instagram', chats: [chats[1], chats[1]] });
      const seen = async () => [(await read(agent, 'broadcasts', ['id', both])).length, (await read(agent, 'broadcasts', ['id', other])).length];
      await only(X);
      expect(await seen()).toEqual([1, 0]);
      await only(A);
      expect(await seen()).toEqual([0, 0]);
    });

    it('an SMS campaign has no channel of the list: everybody sees it and may resume it', async () => {
      const id = await campaign(null, [], { status: 'paused' });
      onTestFinished(async () => { await q('DELETE FROM broadcasts WHERE id=$1', [id]); });
      await q("UPDATE broadcasts SET channel='sms', template_name='' WHERE id=$1", [id]);
      for (const channels of [[A], [X], []]) {
        await only(...channels);
        expect([(await read(agent, 'broadcasts', ['id', id])).length, (await read(agent, 'broadcast_recipients', ['broadcast_id', id])).length]).toEqual([1, 2]);
        for (const path of ['/api/broadcasts/ID/retries', '/api/whatsapp/broadcast/ID/reconcile', '/api/analytics/campaign-details?campaignId=ID'])
          expect((await call(agent, 'GET', path, undefined, id)).status, path).toBe(200);
        expect((await call(agent, 'GET', '/api/dashboard/operations')).body.latestBroadcast).toMatchObject({ id, channel: 'sms' });
      }
      expect((await call(agent, 'POST', '/api/whatsapp/broadcast/ID/resume', { scope: 'pending' }, id)).status).toBe(202);
    });

    it('members without a channel list cost nothing per campaign: nobody\'s people are read for the list', async () => {
      const peopleRead = (node: { 'Relation Name'?: string; 'Actual Loops': number; Plans?: never[] }): number =>
        (node['Relation Name'] === 'broadcast_recipients' ? node['Actual Loops'] : 0) + (node.Plans ?? []).reduce((sum, plan) => sum + peopleRead(plan), 0);
      const cost = () => withTenant(agent.context, async (tx) => {
        const { text, values } = compileSelect({ resource: 'broadcasts', operation: 'select', filters: [] }, agent.context, true, true);
        const [row] = await tx.$queryRawUnsafe<{ 'QUERY PLAN': [{ Plan: never }] }[]>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, ...values);
        return peopleRead(row['QUERY PLAN'][0].Plan);
      });
      expect(await cost()).toBe(0);
      await only(A);
      expect(await cost(), 'the same reading finds them for a member with a list').toBeGreaterThan(0);
    });

    it('renaming and deleting through the data API leave another campaign as it is', async () => {
      const [hidden, shown] = [await campaign(B), await campaign(A)];
      const name = async (id: string) => (await q('SELECT name FROM broadcasts WHERE id=$1', [id]))[0]?.name;
      const change = async (method: string, id: string) => {
        const spec = { resource: 'broadcasts', operation: method === 'PATCH' ? 'update' as const : 'delete' as const, filters: [{ field: 'id', op: 'eq' as const, value: id }], ...(method === 'PATCH' && { values: { name: 'Renamed' } }) };
        const { url } = encodeQuery(spec);
        const path = url.split('?')[0];
        const request = await signedRequest(agent, method, url, spec.values);
        setRouteHeader(request.headers, path);
        const route = await import('@/app/api/crm/[resource]/route');
        return answer(await callRoute(route[method as 'PATCH' | 'DELETE'] as never, request, { resource: path.split('/').at(-1)! }));
      };
      await only(A);
      const before = await name(hidden);
      for (const method of ['PATCH', 'DELETE']) {
        expect(await change(method, hidden), method).toEqual(await change(method, randomUUID()));
        expect(await name(hidden), method).toBe(before);
      }
      expect((await change('PATCH', shown)).status).toBe(200);
      expect(await name(shown)).toBe('Renamed');
      expect((await change('DELETE', shown)).status).toBe(200);
      expect(await name(shown)).toBeUndefined();
    });

    it('labels, orders and Home follow too', async () => {
      const newest = await campaign(B);
      const eid = async (user: FixtureUser) => (await call(user, 'GET', `/api/broadcasts/organise?ids=${onA},${onB}&label=eid`)).body;
      const latest = async (user: FixtureUser) => (await call(user, 'GET', '/api/dashboard/operations')).body.latestBroadcast?.id;
      const orders = async (id: string) => (await call(agent, 'GET', `/api/broadcasts/sales?ids=${id}`)).body.sales[id];
      await only(A);
      expect(await eid(agent)).toMatchObject({ by_campaign: { [onA]: ['Eid'] }, ids: [onA] });
      expect(Object.keys((await eid(agent)).by_campaign)).toEqual([onA]);
      expect(await latest(agent)).toBe(onA);
      expect(await orders(onB)).toEqual({ orders: 0, revenue: [] });
      await free();
      for (const user of [owner, agent]) {
        expect(Object.keys((await eid(user)).by_campaign).sort()).toEqual([onA, onB].sort());
        expect((await eid(user)).ids).toHaveLength(3);
        expect(await latest(user)).toBe(newest);
      }
    });

    it('My dashboards count and name the same campaigns', async () => {
      const sent = async (user: FixtureUser, group: string, where: object[] = []) => {
        const cards = JSON.stringify([{ id: 'c', measures: ['campaigns.sent'], group, where }]);
        const { status, body } = await call(user, 'GET', `/api/analytics/explore?preset=7d&cards=${encodeURIComponent(cards)}`);
        expect([status, body.cards[0].status], JSON.stringify(body)).toEqual([200, 'ok']);
        return { ids: body.cards[0].rows.map((row: { key: string }) => row.key), total: body.cards[0].totals[0] };
      };
      const [{ n }] = await q("SELECT count(*)::int AS n FROM broadcast_recipients WHERE account_id=$1 AND status='sent'", [account()]);
      for (const user of [owner, admin, agent]) {
        expect((await sent(user, 'campaign')).ids).toEqual(expect.arrayContaining([onA, onB, split]));
        expect((await sent(user, 'day')).total).toBe(n);
      }
      await only(A);
      const { ids, total } = await sent(agent, 'campaign');
      expect(ids).toContain(onA);
      expect(ids).not.toContain(onB);
      expect(ids).not.toContain(split);
      expect((await sent(agent, 'day')).total, 'the same total by day').toBe(total);
      expect(total).toBeLessThan(n);
      expect((await sent(agent, 'day', [{ group: 'campaign', keys: [onB] }])).total).toBe(0);
      expect((await sent(agent, 'day', [{ group: 'campaign', keys: [onA] }])).total).toBe(2);
    });

    it('changing the cost cap, the archive and the labels need the same access', async () => {
      const cap = await campaign(B), known = await campaign(A), unknown = randomUUID();
      const stored = async (id: string) => (await q(`SELECT cost_cap_minor::int AS cap, archived_at IS NOT NULL AS archived,
        ARRAY(SELECT l.name FROM broadcast_labels l WHERE l.broadcast_id=b.id) AS labels FROM broadcasts b WHERE id=$1`, [id]))[0];
      // A cap is for a campaign that still sends, the archive for one that is done.
      const changes: [string, string, string, unknown?][] = [['PATCH', '/api/broadcasts/ID/cost-cap', 'paused', { capMinor: 5000 }],
        ['PUT', '/api/broadcasts/ID/labels', 'sent', { labels: ['Diwali'] }], ['POST', '/api/broadcasts/ID/archive', 'sent'], ['DELETE', '/api/broadcasts/ID/archive', 'sent']];
      const now = (status: string) => q('UPDATE broadcasts SET status=$2 WHERE id = ANY($1::uuid[])', [[cap, known], status]);
      // A cap needs a price in rupees; CI's database has none. The table is shared, so only a row of this test is taken out again.
      const price = await q("INSERT INTO rate_cards(category,country_code,currency,price_minor) VALUES('marketing','IN','INR',100) ON CONFLICT DO NOTHING RETURNING id");
      onTestFinished(async () => { await q('DELETE FROM rate_cards WHERE id = ANY($1)', [price.map((row) => row.id)]); });
      await only(A);
      for (const [method, path, status, body] of changes) {
        await now(status);
        const missing = await call(agent, method, path, body, unknown);
        expect(missing.status, path).toBe(404);
        if (method === 'DELETE') await q('UPDATE broadcasts SET archived_at=now() WHERE id=$1', [cap]);
        const before = await stored(cap);
        expect(await call(agent, method, path, body, cap), `${method} ${path}`).toEqual(missing);
        expect(await stored(cap), `${method} ${path}`).toEqual(before);
        expect((await call(agent, method, path, body, known)).status, `${method} ${path}`).toBe(200);
      }
      expect(await stored(known)).toEqual({ cap: 5000, archived: false, labels: ['Diwali'] });
      await free();
      for (const user of [owner, admin, agent])
        for (const [method, path, status, body] of changes) {
          await now(status);
          expect((await call(user, method, path, body, cap)).status, `${method} ${path}`).toBe(200);
        }
    });

    it('an archived template is drawn for a campaign the member may see', async () => {
      const name = `kept_${seed}`;
      await q("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status,archived_at) VALUES($1,$2,$3,'en','Hi','APPROVED',now())", [account(), owner.userId, name]);
      await q('UPDATE broadcasts SET template_name=$2 WHERE id = ANY($1::uuid[])', [[onA, onB, split], name]);
      const drawn = async (user: FixtureUser, id: string) => (await call(user, 'GET', `/api/whatsapp/templates/sent?broadcast=${id}&name=${name}`)).body.templates.length;
      for (const user of [owner, admin, agent]) for (const id of [onA, onB, split]) expect(await drawn(user, id)).toBe(1);
      await only(A);
      expect([await drawn(agent, onA), await drawn(agent, onB), await drawn(agent, split), await drawn(agent, randomUUID())]).toEqual([1, 0, 0, 0]);
    });

    it('pausing, stopping and taking off the schedule stay possible, and the public API reads every campaign', async () => {
      await only(A);
      const live = await campaign(B, [], { status: 'sending' });
      expect((await call(agent, 'POST', '/api/broadcasts/ID/pause', {}, live)).status).toBe(200);
      expect((await call(agent, 'POST', '/api/broadcasts/ID/cancel-remaining', {}, live)).status).toBe(200);
      const later = await campaign(B, [], { status: 'scheduled' });
      expect((await call(agent, 'DELETE', '/api/broadcasts/ID/schedule', undefined, later)).status).toBe(200);
      const path = `/api/v1/broadcasts/${onB}`;
      const { GET } = await routes['/api/v1/broadcasts/ID']();
      expect((await callRoute(GET as never, apiKeyRequest(pair.a.apiKey, 'GET', path), { id: onB })).status).toBe(200);
    });
  });

  describe('the quality and limit of a number', () => {
    const FIGURES = { quality_rating: 'GREEN', messaging_limit_tier: 'TIER_1K' };
    const NONE = { quality_rating: null, messaging_limit_tier: null };
    const numbers = async (user: FixtureUser) => Object.fromEntries((await read(user, 'whatsapp_config')).map((row) => [row.id, row]));

    it('are for members who may use it; its name and status are for everybody', async () => {
      await only(B);
      const seen = await numbers(agent);
      expect(seen[A]).toMatchObject({ ...NONE, display_name: 'Shop A', status: 'connected' });
      expect(seen[B]).toMatchObject(FIGURES);
      expect((await call(agent, 'GET', '/api/whatsapp/health')).body).toEqual({ state: 'connected', numberId: A, displayPhoneNumber: null, quality: 'UNKNOWN', limit: null });
      expect((await call(agent, 'GET', `/api/whatsapp/health?number=${B}`)).body).toMatchObject({ state: 'connected', quality: 'GREEN' });
    });

    it('filtering and sorting by them follow too', async () => {
      const ids = async (user: FixtureUser, filter?: [string, string], sort?: string) => (await read(user, 'whatsapp_config', filter, sort)).map((row) => row.id);
      await q("UPDATE whatsapp_config SET quality_rating='RED' WHERE id=$1", [A]);
      try {
        for (const user of [owner, admin, agent]) {
          expect(await ids(user, ['quality_rating', 'GREEN'])).toEqual([B]);
          expect(await ids(user, undefined, 'quality_rating')).toEqual([A, B]);
        }
        await only(A);
        expect(await ids(agent, ['quality_rating', 'GREEN'])).toEqual([]);
        expect(await ids(agent, ['messaging_limit_tier', 'TIER_1K'])).toEqual([A]);
        // An unknown value comes first in descending order.
        expect(await ids(agent, undefined, 'quality_rating')).toEqual([B, A]);
      } finally {
        await q("UPDATE whatsapp_config SET quality_rating='GREEN' WHERE id=$1", [A]);
      }
    });

    it('are as before for owners, admins and members without a limit', async () => {
      for (const user of [owner, admin, agent]) {
        const seen = await numbers(user);
        for (const id of [A, B]) expect(seen[id]).toMatchObject(FIGURES);
        expect((await call(user, 'GET', '/api/whatsapp/health')).body).toMatchObject({ state: 'connected', quality: 'GREEN', limit: { kind: 'tier' } });
      }
    });
  });
});
