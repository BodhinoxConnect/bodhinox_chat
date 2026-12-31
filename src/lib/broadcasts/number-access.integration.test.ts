// Campaign sending follows the member's channel access, on PostgreSQL through the real routes, sessions, roles and row-level
// security. Only the calls to Meta are replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { createCampaign } from './create-campaign';

const seed = String(Date.now()).slice(-5);
const DAY = 86_400_000;
const REFUSED = { status: 403, body: { code: 'number_not_allowed', error: expect.stringContaining('do not have access') } };

describe.skipIf(!fixtureDatabaseUrls())('campaign numbers and the channel access of a member, on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  /** A is the default number. Both belong to one WhatsApp account. */
  let A = '', B = '', template = '', other = '', tag = '';
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser;
  let phones = 0;
  const sentFrom: string[] = [];
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;

  /** Limits the agent to these numbers; null takes the limit away. */
  const only = async (...numbers: string[]) => {
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [pair.a.accountId]);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [pair.a.accountId, agent.userId]);
    for (const number of numbers) await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [pair.a.accountId, agent.userId, number]);
  };
  const free = () => q('DELETE FROM member_channel_scopes WHERE account_id=$1', [pair.a.accountId]);

  type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
  const routes: Record<string, () => Promise<Record<string, unknown>>> = {
    '/api/broadcasts/create': () => import('@/app/api/broadcasts/create/route'),
    '/api/broadcasts/api-campaigns': () => import('@/app/api/broadcasts/api-campaigns/route'),
    '/api/broadcasts/test': () => import('@/app/api/broadcasts/test/route'),
    '/api/broadcasts/reach': () => import('@/app/api/broadcasts/reach/route'),
    '/api/broadcasts/products': () => import('@/app/api/broadcasts/products/route'),
    '/api/broadcasts/daily-limit': () => import('@/app/api/broadcasts/daily-limit/route'),
    '/api/broadcasts/ID/schedule': () => import('@/app/api/broadcasts/[id]/schedule/route'),
    '/api/broadcasts/ID/pause': () => import('@/app/api/broadcasts/[id]/pause/route'),
    '/api/broadcasts/ID/cancel-remaining': () => import('@/app/api/broadcasts/[id]/cancel-remaining/route'),
    '/api/broadcasts/ID/ab-release': () => import('@/app/api/broadcasts/[id]/ab-release/route'),
    '/api/whatsapp/broadcast/ID/resume': () => import('@/app/api/whatsapp/broadcast/[id]/resume/route'),
  };
  const call = async (user: FixtureUser, method: string, path: string, body?: unknown, id = '') => {
    const [name, query] = path.split('?');
    const request = await signedRequest(user, method, path.replace('ID', id), body);
    setRouteHeader(request.headers, name.replace('ID', id));
    const handler = (await routes[name]())[method] as Handler;
    const response = await callRoute(handler as never, request, { id });
    void query;
    return { status: response.status, body: await response.json() };
  };
  const input = (over: Record<string, unknown> = {}) => ({ name: `Access ${randomUUID()}`, templateId: template, audience: { type: 'tags', tagIds: [tag] }, variables: {}, ...over });
  const create = (user: FixtureUser, over: Record<string, unknown> = {}) => call(user, 'POST', '/api/broadcasts/create', input(over));
  /** A campaign the owner made. */
  const made = async (over: Record<string, unknown> = {}) => (await createCampaign(owner.context, input(over) as Parameters<typeof createCampaign>[1])).id;
  const set = (id: string, status: string, people = 'pending') => Promise.all([
    q('UPDATE broadcasts SET status=$2, pause_reason=NULL WHERE id=$1', [id, status]),
    q("UPDATE broadcast_recipients SET status=$2 WHERE broadcast_id=$1 AND status<>'held'", [id, people]),
    q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [id])]);
  const resume = (user: FixtureUser, id: string, scope = 'pending') => call(user, 'POST', '/api/whatsapp/broadcast/ID/resume', { scope }, id);
  const status = async (id: string) => (await q('SELECT status FROM broadcasts WHERE id=$1', [id]))[0].status;
  const queued = async (id: string) => (await q("SELECT count(*)::int AS n FROM jobs WHERE status='pending' AND payload->>'broadcastId'=$1", [id]))[0].n;
  const count = async () => (await q('SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1', [pair.a.accountId]))[0].n;
  const numberOf = async (id: string) => (await q('SELECT whatsapp_config_id::text AS id FROM broadcasts WHERE id=$1', [id]))[0].id;
  /** Runs the campaign's queued jobs, also the follow-up ones, until none is left. */
  const work = async (id: string, change: (payload: Record<string, unknown>) => Record<string, unknown> = (payload) => payload) => {
    for (let i = 0; i < 10; i++) {
      const jobs = await q("UPDATE jobs SET status='done' WHERE status='pending' AND payload->>'broadcastId'=$1 RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts", [id]);
      if (!jobs.length) return;
      for (const job of jobs) await handleJob({ ...job, payload: change(job.payload), lease_token: randomUUID() });
    }
    throw new Error('jobs never end');
  };
  /** Disconnects numbers for the time of `run`. */
  const without = async (numbers: string[], run: () => Promise<void>) => {
    const kept = await q('SELECT id::text, access_token FROM whatsapp_config WHERE id=ANY($1::uuid[])', [numbers]);
    await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=ANY($1::uuid[])", [numbers]);
    try { await run(); } finally {
      for (const row of kept) await q("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [row.id, row.access_token]);
    }
  };
  const later = () => new Date(Date.now() + DAY).toISOString();

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'number-access' });
    ({ owner, admin, agent } = pair.a.users);
    const { accountId } = pair.a;
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [accountId]);
    const add = async (name: string, standard: boolean) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,display_name,messaging_limit_tier)
      VALUES($1,$2,$3,$4,$5,'connected',$6,$7,'TIER_1K') RETURNING id::text`, [accountId, owner.userId, `${name}-${accountId}`, `waba-${accountId}`, encrypt('test-only-token'), standard, `Shop ${name}`]))[0].id;
    A = await add('A', true);
    B = await add('B', false);
    const text = async (name: string) => (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,$3,'en','Utility','APPROVED',$3,$4) RETURNING id::text`, [accountId, owner.userId, name, `waba-${accountId}`]))[0].id;
    [template, other] = [await text('access_a'), await text('access_b')];
    tag = (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, owner.userId, randomUUID()]))[0].id;
    for (let i = 0; i < 10; i++) {
      const phone = `+9197${seed}${String(phones++).padStart(3, '0')}`;
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$3) RETURNING id::text', [accountId, owner.userId, phone]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, id, tag]);
    }
  }, 180_000);
  beforeEach(() => {
    for (const name of ['CAMPAIGN_MULTI_NUMBER_ENABLED', 'CAMPAIGN_AB_TEST_ENABLED', 'CAMPAIGN_AB_HOLDOUT_ENABLED', 'PRODUCT_TEMPLATES_ENABLED', 'CAMPAIGN_DAILY_LIMIT_ENABLED']) vi.stubEnv(name, 'true');
    sentFrom.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      sentFrom.push({ A, B }[String(url).split('/').at(-2)![0]]!);
      return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
    }));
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

  it('creates now, scheduled, with version B or from several numbers only with access to every number, also the default', async () => {
    await only(B);
    const before = await count();
    const abTest = { templateId: other, variables: {} };
    for (const over of [{ whatsappConfigId: A }, {}, { whatsappConfigId: A, scheduledAt: later() }, { whatsappConfigId: A, abTest }, { abTest },
      { whatsappConfigId: A, numbers: { mode: 'split', ids: [A, B] } }, { numbers: { mode: 'own' } }]) expect(await create(agent, over), JSON.stringify(over)).toMatchObject(REFUSED);
    // The main number is theirs, one of the others is not.
    expect((await create(agent, { whatsappConfigId: B, numbers: { mode: 'split', ids: [A, B] } })).status).toBe(400);
    expect(await count(), 'nothing is stored').toBe(before);
    for (const over of [{}, { scheduledAt: later() }, { abTest }]) {
      const response = await create(agent, { whatsappConfigId: B, ...over });
      expect(response.status, JSON.stringify(over)).toBe(202);
      expect(await numberOf(response.body.id)).toBe(B);
    }
    // No number of theirs is left.
    await only();
    expect(await create(agent, { whatsappConfigId: B })).toMatchObject(REFUSED);
    await only(A);
    expect(await numberOf((await create(agent)).body.id)).toBe(A);
  });

  it('changes nothing for owners, admins and members without a limit', async () => {
    for (const user of [owner, admin, agent]) {
      for (const over of [{}, { whatsappConfigId: B }]) expect((await create(user, over)).status).toBe(202);
      expect((await call(user, 'POST', '/api/broadcasts/api-campaigns', { name: 'API', templateId: template })).status).toBe(201);
      expect((await call(user, 'POST', '/api/broadcasts/reach', { audience: { type: 'tags', tagIds: [tag] } })).body).toMatchObject({ count: 10, dailyLimit: { perDay: 1000 } });
      const id = await made({ scheduledAt: later() });
      expect((await call(user, 'PATCH', '/api/broadcasts/ID/schedule', { scheduledAt: later() }, id)).status).toBe(200);
      await set(id, 'paused');
      expect((await resume(user, id)).status).toBe(202);
    }
  });

  it('judges a custom role by its level in Chats and its own list of numbers', async () => {
    await setCustomRole(agent, { base: 'admin', access: { campaigns: 'admin', chats: 'agent' } });
    expect((await create(agent)).status).toBe(202);
    await only(B);
    const id = await made({ scheduledAt: later() });
    expect(await create(agent)).toMatchObject(REFUSED);
    expect(await call(agent, 'PATCH', '/api/broadcasts/ID/schedule', { sendNow: true }, id)).toMatchObject(REFUSED);
    expect((await create(agent, { whatsappConfigId: B, numbers: { mode: 'split', ids: [A, B] } })).status).toBe(400);
    expect((await create(agent, { whatsappConfigId: B })).status).toBe(202);
    // Without Chats the list still counts; with Manage in Chats there is no limit, as in the inbox.
    await setCustomRole(agent, { base: 'agent', access: { campaigns: 'agent', chats: 'none' } });
    expect(await create(agent)).toMatchObject(REFUSED);
    await setCustomRole(agent, { base: 'admin', access: { campaigns: 'agent', chats: 'admin' } });
    expect((await create(agent)).status).toBe(202);
  });

  it('API campaigns and test sends', async () => {
    await only(B);
    const before = await count();
    const test = (over: object = {}) => call(agent, 'POST', '/api/broadcasts/test', { templateId: template, phones: [`+9196${seed}001`], variables: {}, ...over });
    const api = (over: object = {}) => call(agent, 'POST', '/api/broadcasts/api-campaigns', { name: 'API', templateId: template, ...over });
    for (const over of [{}, { whatsappConfigId: A }]) {
      expect(await test(over)).toMatchObject(REFUSED);
      expect(await api(over)).toMatchObject(REFUSED);
    }
    expect([sentFrom, await count()]).toEqual([[], before]);
    expect((await test({ whatsappConfigId: B })).body).toMatchObject({ results: [{ ok: true }] });
    expect(sentFrom).toEqual([B]);
    expect(await numberOf((await api({ whatsappConfigId: B })).body.id)).toBe(B);
  });

  it('the public API with a key and the campaigns already waiting go on as before', async () => {
    await only(B);
    const { POST } = await import('@/app/api/v1/broadcasts/route');
    const body = { name: 'Key', template_name: 'access_a', template_language: 'en', recipients: [{ to: `+9196${seed}002` }] };
    const response = await callRoute(POST as never, apiKeyRequest(pair.a.apiKey, 'POST', '/api/v1/broadcasts', body));
    expect(response.status).toBeLessThan(300);
    const { id: campaign } = (await call(owner, 'POST', '/api/broadcasts/api-campaigns', { name: 'API', templateId: template })).body;
    const { POST: add } = await import('@/app/api/v1/broadcasts/[id]/recipients/route');
    expect((await callRoute(add as never, apiKeyRequest(pair.a.apiKey, 'POST', `/api/v1/broadcasts/${campaign}/recipients`, { recipients: [{ to: `+9196${seed}003` }] }), { id: campaign })).status).toBeLessThan(300);
    // Made by the member before the limit: the worker sends it from its number.
    await free();
    const { id } = (await create(agent, { scheduledAt: later() })).body;
    await only(B);
    await q("UPDATE broadcasts SET scheduled_at=now() - interval '1 minute' WHERE id=$1", [id]);
    const [job] = await q("UPDATE jobs SET status='done' WHERE status='pending' AND payload->>'broadcastId'=$1 RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts", [id]);
    await handleJob({ ...job, lease_token: randomUUID() });
    expect(sentFrom.length).toBeGreaterThan(0);
    expect(new Set(sentFrom)).toEqual(new Set([A]));
  });

  it('starts and moves a scheduled campaign only with access; cancelling stays possible', async () => {
    const [onA, onB, both] = [await made({ scheduledAt: later() }), await made({ scheduledAt: later(), whatsappConfigId: B }),
      await made({ scheduledAt: later(), whatsappConfigId: A, numbers: { mode: 'split', ids: [A, B] } })];
    // From before numbers were kept: it goes out from the default number.
    const old = await made({ scheduledAt: later() });
    await q('UPDATE broadcasts SET whatsapp_config_id=NULL WHERE id=$1', [old]);
    await only(B);
    const at = () => q('SELECT id::text, scheduled_at FROM broadcasts WHERE id=ANY($1::uuid[]) ORDER BY id', [[onA, both, old]]);
    const before = await at();
    for (const id of [onA, both, old]) for (const body of [{ sendNow: true }, { scheduledAt: later() }])
      expect(await call(agent, 'PATCH', '/api/broadcasts/ID/schedule', body, id)).toMatchObject(REFUSED);
    expect(await at()).toEqual(before);
    for (const body of [{ scheduledAt: later() }, { sendNow: true }]) expect((await call(agent, 'PATCH', '/api/broadcasts/ID/schedule', body, onB)).status).toBe(200);
    for (const id of [onA, both, old]) expect((await call(agent, 'DELETE', '/api/broadcasts/ID/schedule', undefined, id)).status).toBe(200);
    // An SMS campaign (v2.3-b) goes out from no WhatsApp number, so the limit does not stop it.
    const sms = await made({ scheduledAt: later() });
    await q("UPDATE broadcasts SET channel='sms', whatsapp_config_id=NULL WHERE id=$1", [sms]);
    for (const body of [{ scheduledAt: later() }, { sendNow: true }]) expect((await call(agent, 'PATCH', '/api/broadcasts/ID/schedule', body, sms)).status).toBe(200);
  });

  it('resumes and retries only with access to every number that would send; pausing and stopping stay possible', async () => {
    const [onA, onB, both] = [await made(), await made({ whatsappConfigId: B }), await made({ whatsappConfigId: A, numbers: { mode: 'split', ids: [A, B] } })];
    for (const id of [onA, onB, both]) await set(id, 'paused');
    await only(B);
    for (const id of [onA, both]) {
      expect(await resume(agent, id)).toMatchObject(REFUSED);
      expect([await status(id), await queued(id)]).toEqual(['paused', 0]);
    }
    expect((await resume(agent, onB)).status).toBe(202);
    for (const id of [onA, onB, both]) await set(id, 'failed', 'failed');
    for (const id of [onA, both]) {
      expect(await resume(agent, id, 'failed')).toMatchObject(REFUSED);
      expect((await resume(agent, id, 'all')).status).toBe(400);
      expect(await queued(id)).toBe(0);
    }
    expect((await resume(agent, onB, 'failed')).status).toBe(202);
    // Only people of their own number are left.
    await q("UPDATE broadcast_recipients SET status='sent' WHERE broadcast_id=$1 AND whatsapp_config_id=$2", [both, A]);
    expect((await resume(agent, both, 'failed')).status).toBe(202);
    for (const id of [onA, both]) {
      await set(id, 'sending');
      expect((await call(agent, 'POST', '/api/broadcasts/ID/pause', {}, id)).status).toBe(200);
      expect((await call(agent, 'POST', '/api/broadcasts/ID/cancel-remaining', {}, id)).status).toBe(200);
      expect(await status(id)).toBe('cancelled');
    }
  });

  it('Resume also needs access to the number of people an A/B test holds back', async () => {
    const id = await made({ whatsappConfigId: A, numbers: { mode: 'split', ids: [A, B] } });
    await set(id, 'paused');
    await q("UPDATE broadcast_recipients SET status='held' WHERE broadcast_id=$1 AND whatsapp_config_id=$2", [id, A]);
    await only(B);
    expect(await resume(agent, id)).toMatchObject(REFUSED);
    expect([await status(id), await queued(id)]).toEqual(['paused', 0]);
    await only(A, B);
    expect((await resume(agent, id)).status).toBe(202);
  });

  it('a retry sends only from the numbers it was asked for, also when another one works again before it runs', async () => {
    const id = await made({ whatsappConfigId: A, numbers: { mode: 'split', ids: [A, B] } });
    await set(id, 'failed', 'failed');
    // Meta failed them after accepting them: a new send takes the message id away, so nobody left out may lose theirs.
    await q("UPDATE broadcast_recipients SET whatsapp_message_id='wamid.' || id WHERE broadcast_id=$1", [id]);
    await only(B);
    await without([A], async () => { expect((await resume(agent, id, 'failed')).status).toBe(202); });
    await work(id);
    expect(sentFrom).toEqual([B, B, B, B, B]);
    expect(await q(`SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 AND whatsapp_config_id=$2 AND status='failed' AND whatsapp_message_id='wamid.' || id`, [id, A])).toEqual([{ n: 5 }]);
    // Asked for again by somebody with both numbers, the others go out as well.
    expect((await resume(owner, id, 'failed')).status).toBe(202);
    await work(id);
    expect(sentFrom.filter((from) => from === A)).toHaveLength(5);
  });

  describe('a retry of more people than one pass takes', () => {
    /** Nobody works on it any more: five people wait on `waiting`, and 1,001 failed ones have B, all but one opted out since. */
    const stalled = async (waiting: string) => {
      const id = await made({ whatsappConfigId: A, numbers: { mode: 'split', ids: [A, B] } });
      await set(id, 'sending');
      await q("UPDATE broadcast_recipients SET status='sent' WHERE broadcast_id=$1 AND whatsapp_config_id=$2", [id, waiting === A ? B : A]);
      await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone,opted_out_at)
          SELECT $1,$2,'Left ' || n,'+9195' || $4 || lpad((n + $5)::text,5,'0'),CASE WHEN n > 1 THEN now() END FROM generate_series(1,1001) n RETURNING id, name)
        INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,whatsapp_config_id,created_at)
        SELECT $1,$3,id,'failed',$6,now() - interval '2 hours' + (substr(name,6)::int * interval '1 millisecond') FROM c`,
      [pair.a.accountId, owner.userId, id, seed, (phones += 2000), B]);
      return id;
    };
    const waitingOn = async (id: string, number: string) => (await q("SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 AND status='pending' AND whatsapp_config_id=$2", [id, number]))[0].n;

    it('does not start people who wait on a number it was not asked for', async () => {
      const id = await stalled(A);
      await only(B);
      expect((await resume(agent, id, 'failed')).status).toBe(202);
      await work(id);
      expect(sentFrom).toEqual([B]);
      expect([await waitingOn(id, A), await status(id)]).toEqual([5, 'sending']);
      expect(await resume(agent, id)).toMatchObject(REFUSED);
    });

    it('goes on with the waiting people when they are on its own number', async () => {
      const id = await stalled(B);
      await only(B);
      expect((await resume(agent, id, 'failed')).status).toBe(202);
      await work(id);
      expect(sentFrom).toEqual([B, B, B, B, B, B]);
      expect([await waitingOn(id, B), await status(id)]).toEqual([0, 'sent']);
    });

    it.each(['a member without a limit', 'a job queued by the release before'])('goes on with everybody as before for %s', async (who) => {
      const id = await stalled(A);
      const old = who.startsWith('a job');
      if (old) await only(B);
      expect((await resume(old ? agent : owner, id, 'failed')).status).toBe(202);
      expect((await q("SELECT payload ? 'allowedNumbers' AS set FROM jobs WHERE status='pending' AND payload->>'broadcastId'=$1", [id]))[0].set).toBe(old);
      await work(id, ({ allowedNumbers: _new, ...payload }) => { void _new; return payload; });
      expect([sentFrom.filter((from) => from === B).length, sentFrom.filter((from) => from === A).length]).toEqual([1, 5]);
      expect([await waitingOn(id, A), await status(id)]).toEqual([0, 'sent']);
    });

    it('goes on with everybody when a worker of the release before handed the list on to the waiting people', async () => {
      const id = await stalled(A);
      await q("UPDATE broadcast_recipients SET status='pending' WHERE broadcast_id=$1 AND status='failed'", [id]);
      expect((await resume(owner, id)).status).toBe(202);
      await work(id, (payload) => ({ ...payload, allowedNumbers: [B] }));
      expect([sentFrom.filter((from) => from === B).length, sentFrom.filter((from) => from === A).length]).toEqual([1, 5]);
      expect([await waitingOn(id, A), await status(id)]).toEqual([0, 'sent']);
    });
  });

  it('sends the held back people of an A/B test, by choice or with Resume, only with access', async () => {
    const abTest = { templateId: other, variables: {}, holdout: { percent: 50, metric: 'read', waitHours: 24 } };
    const release = (id: string) => call(agent, 'POST', '/api/broadcasts/ID/ab-release', { version: 'A' }, id);
    const ids: Record<string, string> = {};
    for (const number of [A, B]) {
      ids[number] = await made({ whatsappConfigId: number, abTest });
      await set(ids[number], 'sending', 'sent');
      await q("UPDATE broadcast_ab_holdouts SET state='needs_choice' WHERE broadcast_id=$1", [ids[number]]);
    }
    const held = async (id: string) => (await q("SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 AND status='held'", [id]))[0].n;
    await only(B);
    expect(await release(ids[A])).toMatchObject(REFUSED);
    expect([await held(ids[A]), await queued(ids[A])]).toEqual([5, 0]);
    expect((await release(ids[B])).status).toBe(200);
    expect(await held(ids[B])).toBe(0);
  });

  it('counts, limits and products of a number are for members who may use it', async () => {
    await q("INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,100),($1,$3,50) ON CONFLICT DO NOTHING", [pair.a.accountId, A, B]);
    await only(B);
    const audience = { type: 'tags', tagIds: [tag] };
    for (const over of [{}, { whatsappConfigId: A }]) expect(await call(agent, 'POST', '/api/broadcasts/reach', { audience, ...over })).toMatchObject(REFUSED);
    expect(await call(agent, 'POST', '/api/broadcasts/reach', { audience, whatsappConfigId: B })).toMatchObject({ status: 200, body: { count: 10, ownLimit: { perDay: 50 } } });
    for (const query of ['', `?whatsapp_config_id=${A}`]) expect(await call(agent, 'GET', `/api/broadcasts/products${query}`)).toMatchObject(REFUSED);
    expect(await call(agent, 'GET', `/api/broadcasts/products?whatsapp_config_id=${B}`)).toMatchObject({ status: 200, body: { products: [] } });
    expect((await call(agent, 'GET', '/api/broadcasts/daily-limit')).body.numbers).toMatchObject([{ id: B, per_day: 50 }]);
    expect((await call(admin, 'GET', '/api/broadcasts/daily-limit')).body.numbers).toHaveLength(2);
  });

  it('sets the daily limit only of a number the member may use', async () => {
    const limits = async () => Object.fromEntries((await q('SELECT whatsapp_config_id::text AS id, per_day FROM campaign_number_limits WHERE account_id=$1', [pair.a.accountId])).map((row) => [row.id, row.per_day]));
    const save = (user: FixtureUser, whatsappConfigId: string, perDay: number) => call(user, 'PUT', '/api/broadcasts/daily-limit', { whatsappConfigId, perDay });
    expect((await save(owner, A, 100)).status).toBe(200);
    await setCustomRole(agent, { base: 'admin', access: { campaigns: 'admin', chats: 'agent' } });
    await only(B);
    expect(await save(agent, A, 7)).toMatchObject(REFUSED);
    expect((await limits())[A]).toBe(100);
    expect(await save(agent, B, 60)).toMatchObject({ status: 200, body: { numbers: [{ id: B, per_day: 60 }] } });
    expect((await save(admin, A, 90)).status).toBe(200);
    expect(await limits()).toEqual({ [A]: 90, [B]: 60 });
  });

  it('without a default that works, nothing is taken from another number', async () => {
    const audience = { type: 'tags', tagIds: [tag] };
    const reach = (user: FixtureUser) => call(user, 'POST', '/api/broadcasts/reach', { audience });
    const api = (user: FixtureUser) => call(user, 'POST', '/api/broadcasts/api-campaigns', { name: 'API', templateId: template });
    await only(B);
    // Two numbers and no default: it is not clear which one would send.
    await q('UPDATE whatsapp_config SET is_default=false WHERE id=$1', [A]);
    try { expect(await reach(agent)).toMatchObject(REFUSED); } finally { await q('UPDATE whatsapp_config SET is_default=true WHERE id=$1', [A]); }
    // The default has a problem: its limit is not known, and the other number's is not shown for it.
    await q("UPDATE whatsapp_config SET status='disconnected' WHERE id=$1", [A]);
    try { expect((await reach(owner)).body).toMatchObject({ count: 10, dailyLimit: null }); } finally { await q("UPDATE whatsapp_config SET status='connected' WHERE id=$1", [A]); }
    // No number is connected at all: a campaign may be prepared, but not by a member with a list.
    await without([A, B], async () => {
      const before = await count();
      expect(await api(agent)).toMatchObject(REFUSED);
      expect(await count()).toBe(before);
      expect((await api(owner)).status).toBe(201);
    });
  });
});
