// v1.4-e on PostgreSQL (Meta's HTTP faked, real client): number state and refusals stay inside the workspace, one intent
// per send whatever the route does, campaigns and Inbox rows carry the route, settings are admin only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withJobScope } from '@/lib/jobs/scope';
import { engineSendTemplate, engineSendText } from '@/lib/automations/meta-send';
import { createBroadcast, deliverBroadcast } from './broadcast-core';
import { planBroadcastResume } from './broadcast-resume';
import { encrypt } from './encryption';
import { syncNumberHealth } from './health-sync';
import {
  loadMarketingNumberState, markBroadcastRoute, markMessageRoute, recheckMarketingRoute, recordMarketingRouteRefusal,
  sendTemplateRouted, setMarketingRoute,
} from './marketing-route';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
const phoneA = `61${seed}`, phoneB = `62${seed}`, wabaA = `63${seed}`;
const asAdmin = { accountId: A, userId: adminA, role: 'admin' as const };
let owner: pg.Client;
let cfgA: string, cfgB: string;
let seq = 0;
const nextPhone = () => `44${seed}${String(seq++).padStart(2, '0')}`;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const cfg = (id = cfgA) => one('SELECT * FROM whatsapp_config WHERE id=$1', [id]);
const dbA = () => createAdminClient({ accountId: A, role: 'owner' });

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const ok = () => Response.json({ messages: [{ id: `wamid.route.${randomUUID()}` }] });
const refused = (status: number, code?: number) => Response.json({ error: { message: 'no', ...(code ? { code } : {}) } }, { status });
const paths = () => fetchMock.mock.calls.map(([url]) => String(url).split('/').pop());
const timeout = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));

const intent = (key: string) => one('SELECT status, result FROM outbound_intents WHERE account_id=$1 AND idempotency_key=$2', [A, `${A}:${key}`]);
const send = (key: string) => dispatchOnce(A, key, () => sendTemplateRouted(
  { phoneNumberId: phoneA, accessToken: 'test-only-token', to: '919800000201', templateName: 'route_promo' }, { accountId: A, category: 'Marketing' }));

async function campaign(phones: string[], templateName = 'route_promo') {
  const { broadcastId } = await createBroadcast(dbA(), A, ownerA, { name: 'Route', templateName, recipients: phones.map((p) => ({ to: `+${p}` })) });
  const { plan } = await planBroadcastResume(dbA(), A, broadcastId, 'pending');
  const pass = () => deliverBroadcast(dbA(), plan, { accountId: A, assertLease: () => {}, attemptId: randomUUID(), retryRejected: true });
  return { broadcastId, plan, pass };
}
const campaignRoute = async (id: string) => (await one('SELECT send_route FROM broadcasts WHERE id=$1', [id])).send_route;
const threadRoutes = async (id: string) => (await all(
  "SELECT send_route FROM messages WHERE account_id=$1 AND interactive_payload->>'broadcast_id'=$2", [A, id])).map((r) => r.send_route);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('optimised marketing delivery on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    const worker = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app' || worker[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Route test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerA, adminA, agentA, viewerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Route A',$2),($3,'Route B',$4)", [A, ownerA, B, ownerB]);
    await owner.query(`INSERT INTO account_memberships(account_id,user_id,role)
      VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')`, [A, ownerA, adminA, agentA, viewerA, B, ownerB]);
    const number = async (account: string, user: string, phone: string, waba: string) => (await one(
      `INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,connected_at,is_default)
       VALUES($1,$2,$3,$4,$5,'connected',now(),true) RETURNING id::text`, [account, user, phone, waba, encrypt('test-only-token')])).id;
    cfgA = await number(A, ownerA, phoneA, wabaA);
    cfgB = await number(B, ownerB, phoneB, `64${seed}`);
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status) VALUES
      ($1,$2,'route_promo','Marketing','en_US','Our sale is on','APPROVED'),($1,$2,'route_update','Utility','en_US','Your order shipped','APPROVED')`, [A, ownerA]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, agentA, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockReset().mockImplementation(async () => ok());
    await owner.query(`UPDATE whatsapp_config SET marketing_api_enabled=true, marketing_activity_sharing=false, marketing_api_status='ONBOARDED',
      marketing_api_refused_at=NULL, marketing_api_refused_code=NULL WHERE id=ANY($1::uuid[])`, [[cfgA, cfgB]]);
    await owner.query('DELETE FROM notifications WHERE account_id=ANY($1::uuid[])', [[A, B]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('reads only the workspace\'s own number', async () => {
    expect(await loadMarketingNumberState(A, phoneA)).toEqual({ enabled: true, activitySharing: false, status: 'ONBOARDED', refusedAt: null });
    expect(await loadMarketingNumberState(B, phoneA)).toBeNull();
  });

  it('records a refusal once per 24 hours and tells that workspace\'s owner and admin', async () => {
    await recordMarketingRouteRefusal(A, phoneA, 10);
    const first = await cfg();
    expect(first.marketing_api_refused_code).toBe(10);
    expect(first.marketing_api_refused_at).toBeInstanceOf(Date);
    const alerts = () => all('SELECT user_id FROM notifications WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    expect((await alerts()).map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    await recordMarketingRouteRefusal(A, phoneA, 3);
    await recordMarketingRouteRefusal(B, phoneA, 3); // Another workspace's number: nothing happens.
    expect((await cfg()).marketing_api_refused_at).toEqual(first.marketing_api_refused_at);
    expect((await cfg()).marketing_api_refused_code).toBe(10);
    expect((await cfg(cfgB)).marketing_api_refused_at).toBeNull();
    expect(await alerts()).toHaveLength(2);
  });

  it('a timeout leaves the intent unknown after one request, and it is never sent again', async () => {
    fetchMock.mockImplementationOnce(timeout);
    const key = `route:${randomUUID()}`;
    await expect(send(key)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(paths()).toEqual(['marketing_messages']);
    expect((await intent(key)).status).toBe('unknown');
    await expect(send(key)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a refused endpoint then a normal send is one accepted intent without a route', async () => {
    fetchMock.mockImplementationOnce(async () => refused(404));
    const key = `route:${randomUUID()}`;
    const result = await send(key);
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    expect(await intent(key)).toEqual({ status: 'accepted', result: { messageId: result.messageId } });
    expect((await cfg()).marketing_api_refused_at).not.toBeNull();
  });

  it('a refused template then a normal send is one accepted intent, and the number is not paused', async () => {
    fetchMock.mockImplementationOnce(async () => refused(400, 134101));
    const key = `route:${randomUUID()}`;
    const result = await send(key);
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    expect(await intent(key)).toEqual({ status: 'accepted', result: { messageId: result.messageId } });
    expect(await send(key)).toEqual(result);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await cfg()).marketing_api_refused_at).toBeNull();
    expect(await all('SELECT id FROM notifications WHERE account_id=$1', [A])).toEqual([]);
  });

  it('a campaign whose template is refused on the route reaches everyone the normal way', async () => {
    fetchMock.mockImplementationOnce(async () => refused(400, 134102));
    const { broadcastId, pass } = await campaign([nextPhone(), nextPhone()]);
    expect(await pass()).toMatchObject({ sent: 2 });
    expect(paths()).toEqual(['marketing_messages', 'messages', 'messages']);
    expect(await campaignRoute(broadcastId)).toBeNull();
  });

  it('terms not accepted (131063): one request each, one alert a day to the owner and admin, no pause', async () => {
    fetchMock.mockImplementation(async () => refused(400, 131063));
    await expect(send(`route:${randomUUID()}`)).rejects.toMatchObject({ code: 131063 });
    await expect(send(`route:${randomUUID()}`)).rejects.toMatchObject({ code: 131063 });
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages']);
    expect(await cfg()).toMatchObject({ marketing_api_refused_at: null, marketing_api_refused_code: null });
    const alerts = await all('SELECT user_id, title FROM notifications WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    expect(alerts.map((r) => r.user_id).sort()).toEqual([ownerA, adminA].sort());
    expect(alerts[0].title).toBe('Marketing messages are failing');
  });

  it('a refused endpoint then a timeout on the normal route is unknown, not retried', async () => {
    fetchMock.mockImplementationOnce(async () => refused(404)).mockImplementationOnce(timeout);
    const key = `route:${randomUUID()}`;
    await expect(send(key)).rejects.toBeInstanceOf(UncertainDispatchError);
    await expect(send(key)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await intent(key)).status).toBe('unknown');
  });

  it('a replay returns the stored route without a request', async () => {
    const key = `route:${randomUUID()}`;
    const result = await send(key);
    expect(result.route).toBe('marketing_api');
    expect(await send(key)).toEqual(result);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a marketing campaign uses the route and shows it on the campaign and in the Inbox', async () => {
    const { broadcastId, pass } = await campaign([nextPhone(), nextPhone()]);
    expect(await pass()).toMatchObject({ sent: 2 });
    expect(paths()).toEqual(['marketing_messages', 'marketing_messages']);
    expect(await campaignRoute(broadcastId)).toBe('marketing_api');
    expect(await threadRoutes(broadcastId)).toEqual(['marketing_api', 'marketing_api']);
  });

  it('a business-scoped recipient in the same campaign goes the normal way', async () => {
    const { broadcastId, plan, pass } = await campaign([nextPhone(), nextPhone()]);
    plan.planned[1].phone = 'IN.1234567890';
    await pass();
    expect(paths()).toEqual(['marketing_messages', 'messages']);
    const routes = await threadRoutes(broadcastId);
    expect(routes).toHaveLength(2);
    expect(routes).toEqual(expect.arrayContaining(['marketing_api', null]));
  });

  it('a utility campaign, and any campaign with the switch off, goes the normal way and stores no route', async () => {
    const utility = await campaign([nextPhone()], 'route_update');
    await utility.pass();
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', '');
    const off = await campaign([nextPhone()]);
    await off.pass();
    expect(paths()).toEqual(['messages', 'messages']);
    for (const [, init] of fetchMock.mock.calls) {
      expect(Object.keys(JSON.parse(String(init?.body)))).toEqual(['messaging_product', 'recipient_type', 'to', 'type', 'template']);
    }
    for (const c of [utility, off]) {
      expect(await campaignRoute(c.broadcastId)).toBeNull();
      expect(await threadRoutes(c.broadcastId)).toEqual([null]);
    }
  });

  it('a campaign timeout on the route is uncertain after one request, and a retry pass does not send it', async () => {
    fetchMock.mockImplementation(timeout);
    const { broadcastId, pass } = await campaign([nextPhone()]);
    expect(await pass()).toMatchObject({ sent: 0 });
    const row = await one('SELECT outcome_uncertain_at FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId]);
    expect(row.outcome_uncertain_at).not.toBeNull();
    fetchMock.mockImplementation(async () => ok());
    await pass();
    expect(paths()).toEqual(['marketing_messages']);
    expect(await campaignRoute(broadcastId)).toBeNull();
  });

  it('automation templates use the route and mark the stored message; utility templates and text do not', async () => {
    const contact = (await one("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Route',$3) RETURNING id::text", [A, ownerA, nextPhone()])).id;
    const conversation = (await one(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,channel,status)
      VALUES($1,$2,$3,$4,'whatsapp','open') RETURNING id::text`, [A, ownerA, contact, cfgA])).id;
    const base = { accountId: A, userId: ownerA, conversationId: conversation, contactId: contact };
    const route = async (id: string) => (await one('SELECT send_route FROM messages WHERE account_id=$1 AND message_id=$2', [A, id])).send_route;
    const inJob = <T,>(work: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, work);
    const template = (templateName: string) => inJob(() => engineSendTemplate({ ...base, templateName, language: 'en_US' }));
    const promo = await template('route_promo');
    const update = await template('route_update');
    const text = await inJob(() => engineSendText({ ...base, text: 'Hello' }));
    expect(paths()).toEqual(['marketing_messages', 'messages', 'messages']);
    expect(await route(promo.whatsapp_message_id)).toBe('marketing_api');
    expect(await route(update.whatsapp_message_id)).toBeNull();
    expect(await route(text.whatsapp_message_id)).toBeNull();
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', '');
    const off = await template('route_promo');
    expect(paths().at(-1)).toBe('messages');
    expect(await route(off.whatsapp_message_id)).toBeNull();
    // Another workspace cannot mark A's rows.
    await markMessageRoute(B, off.whatsapp_message_id);
    expect(await route(off.whatsapp_message_id)).toBeNull();
    const { broadcastId } = await campaign([nextPhone()]);
    await markBroadcastRoute(B, broadcastId);
    expect(await campaignRoute(broadcastId)).toBeNull();
  });

  it('admins save the choice with an audit entry; turning it on ends the pause', async () => {
    await owner.query('UPDATE whatsapp_config SET marketing_api_enabled=false, marketing_api_refused_at=now(), marketing_api_refused_code=10 WHERE id=$1', [cfgA]);
    expect(await setMarketingRoute(asAdmin, cfgA, { activity_sharing: true }))
      .toMatchObject({ enabled: false, activity_sharing: true, refused_code: 10, active: false });
    expect(await setMarketingRoute(asAdmin, cfgA, { enabled: true }))
      .toMatchObject({ enabled: true, activity_sharing: true, refused_at: null, refused_code: null, active: true });
    expect(await all("SELECT user_id, resource_id, metadata FROM audit_logs WHERE account_id=$1 AND action='whatsapp.marketing_route.updated' ORDER BY created_at", [A])).toEqual([
      { user_id: adminA, resource_id: cfgA, metadata: { activity_sharing: true } },
      { user_id: adminA, resource_id: cfgA, metadata: { enabled: true } },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses agents, viewers and another workspace\'s number', async () => {
    for (const [userId, role] of [[agentA, 'agent'], [viewerA, 'viewer']] as const) {
      await expect(setMarketingRoute({ accountId: A, userId, role }, cfgA, { enabled: false })).rejects.toThrow();
    }
    await expect(setMarketingRoute(asAdmin, cfgB, { enabled: false })).rejects.toMatchObject({ reason: 'not_found' });
    expect((await cfg()).marketing_api_enabled).toBe(true);
    expect((await cfg(cfgB)).marketing_api_enabled).toBe(true);
  });

  it('Check stores Meta\'s onboarding state, and keeps the old one when Meta does not answer', async () => {
    fetchMock.mockImplementationOnce(async () => Response.json({ marketing_messages_onboarding_status: 'ELIGIBLE' }));
    expect(await recheckMarketingRoute(asAdmin, cfgA)).toMatchObject({ status: 'ELIGIBLE', active: false });
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/${wabaA}?fields=marketing_messages_onboarding_status`);
    fetchMock.mockImplementationOnce(async () => refused(400, 100));
    await expect(recheckMarketingRoute(asAdmin, cfgA)).rejects.toMatchObject({ status: 502, code: 'marketing_check_failed' });
    expect((await cfg()).marketing_api_status).toBe('ELIGIBLE');
  });

  it('Check ends the pause when Meta answers ONBOARDED, and only then', async () => {
    await owner.query('UPDATE whatsapp_config SET marketing_api_refused_at=now(), marketing_api_refused_code=10 WHERE id=$1', [cfgA]);
    fetchMock.mockImplementationOnce(async () => Response.json({ marketing_messages_onboarding_status: 'ELIGIBLE' }));
    expect(await recheckMarketingRoute(asAdmin, cfgA)).toMatchObject({ refused_code: 10, active: false });
    fetchMock.mockImplementationOnce(async () => Response.json({ marketing_messages_onboarding_status: 'ONBOARDED' }));
    expect(await recheckMarketingRoute(asAdmin, cfgA)).toMatchObject({ status: 'ONBOARDED', refused_at: null, refused_code: null, active: true });
  });

  it('the health sync stores the state with its time and keeps it when Meta did not say', async () => {
    const health = { display_phone_number: null, quality_rating: null, messaging_limit_tier: null, name_status: null, code_verification_status: null };
    const sync = (marketing_api_status?: string | null) =>
      syncNumberHealth({ accountId: A, configId: cfgA, fetchHealth: async () => ({ ...health, marketing_api_status }) });
    await owner.query('UPDATE whatsapp_config SET marketing_api_status=NULL, marketing_api_status_at=NULL WHERE id=$1', [cfgA]);
    await sync();
    expect(await cfg()).toMatchObject({ marketing_api_status: null, marketing_api_status_at: null });
    await sync('ONBOARDED');
    const stored = await cfg();
    expect(stored.marketing_api_status).toBe('ONBOARDED');
    expect(stored.marketing_api_status_at).toBeInstanceOf(Date);
    await sync(null);
    expect(await cfg()).toMatchObject({ marketing_api_status: 'ONBOARDED', marketing_api_status_at: stored.marketing_api_status_at });
  });

  it('the columns accept only known values', async () => {
    const { broadcastId } = await campaign([nextPhone()]);
    await expect(owner.query("UPDATE broadcasts SET send_route='x' WHERE id=$1", [broadcastId])).rejects.toThrow(/check/i);
    await expect(owner.query("UPDATE messages SET send_route='x' WHERE account_id=$1", [A])).rejects.toThrow(/check/i);
    await expect(owner.query("UPDATE whatsapp_config SET marketing_api_status='onboarded' WHERE id=$1", [cfgA])).rejects.toThrow(/check/i);
  });
});
