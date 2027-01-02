import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Backlog 62 on PostgreSQL: a token only ever works on what its own login holds. Two live logins in one workspace (the
// index that still allows one per workspace is taken away for this file and put back), one of them expired, and a
// reconnect. Graph is mocked and records which token each call used.
const seed = String(Date.now()).slice(-8);
const X = { adAccount: `81${seed}`, page: `82${seed}`, campaign: `83${seed}`, ad: `84${seed}`, lead: `85${seed}` };
const Y = { adAccount: `91${seed}`, page: `92${seed}`, campaign: `93${seed}`, ad: `94${seed}`, lead: `95${seed}` };
const Z = { adAccount: `71${seed}`, page: `72${seed}` }, extra = `73${seed}`, P = { page: `74${seed}`, lead: `75${seed}` };
/** What each Facebook user sees at Meta, by the first part of its token. */
const USERS: Record<string, { id: string; adAccounts: string[]; pages: string[] }> = {
  first: { id: '5001', adAccounts: [X.adAccount], pages: [X.page] },
  second: { id: '5002', adAccounts: [Y.adAccount, X.adAccount, extra], pages: [Y.page, P.page, X.page] },
  third: { id: '5003', adAccounts: [Z.adAccount, X.adAccount], pages: [Z.page, Y.page] },
  other: { id: '5004', adAccounts: [Z.adAccount], pages: [Z.page] },
  stripped: { id: '5001', adAccounts: [X.adAccount], pages: [] },
};
const userOf = (token: string) => USERS[token.split('-')[0]];
const calls = vi.hoisted(() => ({ list: [] as [string, string, string][], expired: '', usd: '', answers: [] as { name: string; values: string[] }[], photo: new Uint8Array(), during: null as null | (() => Promise<unknown>) }));
vi.mock('@/lib/meta/page-subscription', () => ({ subscribePageFor: vi.fn(async () => {}), releasePageFor: vi.fn(async () => {}) }));
vi.mock('@/lib/storage/server', async (original) => ({ ...(await original<typeof import('@/lib/storage/server')>()),
  getMedia: vi.fn(async () => ({ contentType: 'image/png', object: { Body: { transformToByteArray: async () => calls.photo } } })) }));
vi.mock('./graph', async (original) => {
  const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
  const call = <T>(what: string, answer: (target: string) => T) => vi.fn(async (target: string, token: string) => {
    calls.list.push([what, target, token]);
    // Something that happens while Meta is being asked; the token used is then refused.
    const during = calls.during;
    if (during) { calls.during = null; await during(); }
    if (during || token === calls.expired) throw new MetaApiError('expired', { httpStatus: 400, code: 190 });
    return answer(target);
  });
  let n = 0;
  return {
    ...(await original<typeof import('./graph')>()),
    exchangeLoginToken: vi.fn(async (_c: unknown, name: string) => ({ accessToken: `${name}-user`, userId: userOf(name).id })),
    getTokenUserId: vi.fn(async (_c: unknown, token: string) => (token.startsWith('unknown') ? null : userOf(token).id)),
    getGrantedScopes: vi.fn(async () => SCOPES),
    listAdAccounts: vi.fn(async (token: string) => userOf(token).adAccounts.map((id) => ({ id, name: id, currency: id === calls.usd ? 'USD' : 'INR', businessId: null }))),
    listPages: vi.fn(async (token: string) => userOf(token).pages.map((id) => ({ id, name: id, accessToken: `${token.split('-')[0]}-new-page` }))),
    createCampaign: call('campaign', () => ({ id: `86${seed}${++n}` })), createAdSet: call('adset', () => ({ id: `86${seed}${++n}` })),
    createCreative: call('creative', () => ({ id: `86${seed}${++n}` })), createAd: call('ad', () => ({ id: `86${seed}${++n}` })),
    updateAdObject: call('update', () => undefined), uploadAdImage: call('image', () => ({ hash: 'h', url: null })),
    getAdPreview: call('preview', () => 'https://example.invalid/p'),
    listAdObjects: call('objects', (adAccount) => [X, Y].filter((l) => l.adAccount === adAccount).map((l) => ({
      level: 'campaign', id: l.campaign, campaignId: l.campaign, adsetId: null, name: l.campaign, status: 'ACTIVE', effectiveStatus: 'ACTIVE',
      objective: null, dailyBudgetMinor: 1000, lifetimeBudgetMinor: null, startTime: null, endTime: null }))),
    listCampaigns: call('campaigns', () => []), getInsights: call('insights', () => []), getPlatformInsights: call('platforms', () => []),
    getReach: call('reach', () => []),
    listLeadForms: call('forms', (page) => [{ id: `6${page}`, name: 'Form', status: 'ACTIVE', questions: [] }]),
    listFormLeads: call('form leads', () => ({ leads: [], nextCursor: null })), createLeadForm: call('new form', () => ({ id: `76${seed}` })),
    searchTargeting: vi.fn(async (_type: string, _q: string, token: string) => { calls.list.push(['targeting', '', token]); return []; }),
    getLead: call('lead', (id) => ({ id, createdTime: null, formId: null, adId: null, adName: null, adsetId: null, campaignId: null, campaignName: null, fieldData: calls.answers })),
    postCapiEvents: call('capi', () => undefined),
  };
});

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { createCampaign, listAdAccounts, listFormLeads, listPages } from './graph';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { releasePageFor, subscribePageFor } from '@/lib/meta/page-subscription';
import { addAdAccount, currencyLimitsTx, listAvailableAdAccounts, listLinkedAdAccounts, removeAdAccount, setPrimaryAdAccountTx } from './accounts';
import { handleCapiEventJob, queueConversionEventTx } from './capi';
import {
  disconnect, finishConnection, listChoices, listConnections, loadActiveConnectionTx, MetaAdsError, startConnection, updateCapiSettings, type MetaAdsActor,
} from './connection';
import { createPageLeadForm, listAdPages, searchAdTargeting, duplicateAdDraft, handleAdCreateJob, parseAdCreateInput, requestAdCreate, uploadImageForAd } from './create';
import { handleInsightsSyncJob } from './insights';
import { handleLeadgenFetchJob, handleLeadsSyncJob, handlePageWebhookJob, listLeadFormOptions } from './leads';
import { getAdManageView, handleAdChangeJob, handleAdObjectsSyncJob, requestAdChange, setBudgetCap } from './manage';
import { addPage, listAvailablePages, listLinkedPages, removePage, setPageCountry } from './pages';
import { getStoredAdPreview } from './reports';
import { addProductPhoto, claimWritten, finishWritten, parseWrittenInput } from './written';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), adminA = randomUUID(), adminB = randomUUID();
const asA: MetaAdsActor = { accountId: accountA, userId: adminA, role: 'admin' };
const asB: MetaAdsActor = { accountId: accountB, userId: adminB, role: 'admin' };
const SCOPES = ['ads_read', 'ads_management', 'pages_manage_ads', 'leads_retrieval', 'pages_manage_metadata', 'pages_read_engagement', 'whatsapp_business_manage_events'];
const attempt = { attempts: 1, maxAttempts: 5 };
/** The index is taken away for the whole database: only on a disposable local one, never on the shared remote one. */
const local = !!ownerUrl && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(ownerUrl).hostname);
const ONE_LIVE = "CREATE UNIQUE INDEX IF NOT EXISTS meta_ad_connections_one_live ON meta_ad_connections(account_id) WHERE status <> 'disconnected'";
let owner: pg.Client;
let first: string, second: string;
const env: Record<string, string | undefined> = {};
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;
const failure = async (promise: Promise<unknown>) => promise.then(() => 'resolved', (e) => (e instanceof MetaAdsError ? e.code : e));
/** The tokens used since the last look. */
const used = () => [...new Set(calls.list.splice(0).map(([, , token]) => token))].sort();
const worker = <T>(work: Parameters<typeof withTenant<T>>[1]) => withTenant<T>({ accountId: accountA, role: 'owner' }, work, getWorkerPrisma());
const input = (adAccountId: string) => parseAdCreateInput({
  adAccountId, kind: 'whatsapp', name: `Ad ${randomUUID().slice(0, 6)}`, dailyBudgetMinor: 1000, countries: ['IN'], primaryText: 'Chat', imageHash: 'abcdef0123456789abcdef0123456789',
})!;
async function login(ids: typeof X, name: string, primary: boolean): Promise<string> {
  const [{ id }] = await q(`INSERT INTO meta_ad_connections(account_id,connected_by,status,ad_account_id,ad_account_currency,page_id,user_token_enc,page_token_enc,scopes,connected_at)
    VALUES($1,$2,'active',$3,'INR',$4,$5,$6,$7,now()) RETURNING id::text AS id`, [accountA, adminA, ids.adAccount, ids.page, encrypt(`${name}-user`), encrypt(`${name}-page`), SCOPES]);
  await q("INSERT INTO meta_ad_accounts(account_id,connection_id,ad_account_id,currency,is_primary) VALUES($1,$2,$3,'INR',$4)", [accountA, id, ids.adAccount, primary]);
  await q(`INSERT INTO meta_ad_objects(account_id,connection_id,ad_account_id,level,object_id,name,status,daily_budget_minor)
    VALUES($1,$2,$3,'campaign',$4,'C','ACTIVE',1000),($1,$2,$3,'ad',$5,'A','ACTIVE',NULL)`, [accountA, id, ids.adAccount, ids.campaign, ids.ad]);
  await q("INSERT INTO meta_leads(account_id,connection_id,leadgen_id,page_id) VALUES($1,$2,$3,$4)", [accountA, id, ids.lead, ids.page]);
  return id;
}

describe.skipIf(!local || !appUrl || !workerUrl)('Several Meta logins on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const on = { META_ADS_ENABLED: 'true', META_ADS_MANAGE_ENABLED: 'true', META_ADS_MULTI_LOGIN_ENABLED: 'true', META_APP_ID: '1234', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '5678' };
    for (const key of Object.keys(on)) env[key] = process.env[key];
    Object.assign(process.env, on);
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Logins test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, adminB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Logins A',$2),($3,'Logins B',$4)", [accountA, adminA, accountB, adminB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'admin')", [accountA, adminA, accountB, adminB]);
    await q('DROP INDEX IF EXISTS meta_ad_connections_one_live');
  });
  beforeEach(async () => {
    calls.expired = ''; calls.usd = ''; calls.during = null;
    process.env.META_ADS_MULTI_LOGIN_ENABLED = 'true';
    vi.mocked(releasePageFor).mockClear();
    vi.mocked(subscribePageFor).mockClear();
    await q('DELETE FROM meta_lead_forms WHERE account_id=$1', [accountA]);
    await q('DELETE FROM meta_ad_accounts WHERE account_id=$1', [accountB]);
    await q('DELETE FROM meta_ad_connections WHERE account_id=$1', [accountB]);
    for (const table of ['capi_events', 'meta_leads', 'meta_ad_changes', 'meta_ad_drafts', 'meta_ad_objects', 'meta_ad_accounts', 'meta_ad_connections'])
      await q(`DELETE FROM ${table} WHERE account_id=$1`, [accountA]);
    first = await login(X, 'first', true);
    second = await login(Y, 'second', false);
    calls.list.length = 0;
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    if (owner) {
      // The index first, whatever else fails: other files need it.
      await q('DELETE FROM meta_ad_connections WHERE account_id=$1', [accountA]).catch(() => q("UPDATE meta_ad_connections SET status='disconnected' WHERE account_id=$1", [accountA]));
      await q(ONE_LIVE);
      await q('DELETE FROM capi_events WHERE account_id=$1', [accountA]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('makes, copies and changes ads only with the login that holds their ad account', async () => {
    for (const [ids, id, name] of [[Y, second, 'second'], [X, first, 'first']] as const) {
      const draft = await requestAdCreate(asA, input(ids.adAccount));
      await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
      const copy = await duplicateAdDraft(asA, draft.id);
      await handleAdCreateJob(accountA, { draftId: copy.id }, attempt);
      const change = await requestAdChange(asA, { objectId: ids.campaign, field: 'status', value: 'PAUSED' });
      await handleAdChangeJob(accountA, { changeId: change.id }, attempt);
      await uploadImageForAd(asA, ids.adAccount, Buffer.from('x'), 'a.png');
      await getStoredAdPreview(asA, ids.ad, 'MOBILE_FEED_STANDARD');
      expect(used()).toEqual([`${name}-user`]);
      expect(await q('SELECT DISTINCT connection_id::text AS id, page_id, status FROM meta_ad_drafts WHERE ad_account_id=$1', [ids.adAccount]))
        .toEqual([{ id, page_id: ids.page, status: 'created' }]);
      expect(await q('SELECT connection_id::text AS id, status FROM meta_ad_changes WHERE object_id=$1', [ids.campaign])).toEqual([{ id, status: 'applied' }]);
    }
  });

  it('a product photo goes to Meta with the login of the chosen ad account only, and an expired one does not stop the other (backlog 61)', async () => {
    const sharp = (await import('sharp')).default;
    calls.photo = new Uint8Array(await sharp({ create: { width: 800, height: 600, channels: 3, background: '#c02040' } }).png().toBuffer());
    const [{ id: productId }] = await q("INSERT INTO shop_products(account_id,name) VALUES($1,'Lamp') RETURNING id::text AS id", [accountA]);
    const [{ id: media }] = await q(`INSERT INTO media_objects(account_id,object_key,bucket,content_type,byte_size)
      VALUES($1,$2,'chat-media','image/png',100) RETURNING id::text AS id`, [accountA, `account-${accountA}/lamp.png`]);
    await q('INSERT INTO shop_product_images(account_id,product_id,media_id,position) VALUES($1,$2,$3,0)', [accountA, productId, media]);
    const request = parseWrittenInput({ requestId: randomUUID(), about: 'Lamp', productId }, 'whatsapp')!;
    await claimWritten(asA, request);
    const kept = (await finishWritten(asA, request, 'Lamp', [{ primaryText: 'A', headline: 'B', description: null }]))!;
    for (const [ids, name] of [[Y, 'second'], [X, 'first']] as const) {
      expect(await addProductPhoto(asA, kept.id, ids.adAccount)).toMatchObject({ hash: 'h' });
      expect(used()).toEqual([`${name}-user`]);
    }
    calls.expired = 'first-user';
    expect(await failure(addProductPhoto(asA, kept.id, X.adAccount))).toBe('token_invalid');
    expect(used()).toEqual(['first-user']);
    expect(await addProductPhoto(asA, kept.id, Y.adAccount)).toMatchObject({ hash: 'h' });
    expect(used()).toEqual(['second-user']);
    expect(await failure(addProductPhoto(asA, kept.id, '999'))).toBe('invalid_choice');
    expect(calls.list).toEqual([]);
  });

  it('sends nothing with another login once the own one is gone', async () => {
    const draft = await requestAdCreate(asA, input(X.adAccount));
    const change = await requestAdChange(asA, { objectId: X.campaign, field: 'name', value: 'New' });
    const [event] = await q(`INSERT INTO capi_events(account_id,connection_id,event_name,event_id,source,source_id,event_time)
      VALUES($1,$2,'Purchase','e1','order','o1',now()) RETURNING id::text AS id`, [accountA, first]);
    await q("UPDATE meta_ad_connections SET status='disconnected', user_token_enc='', page_token_enc='' WHERE id=$1", [first]);
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    await handleAdChangeJob(accountA, { changeId: change.id }, attempt);
    await handleLeadgenFetchJob(accountA, { leadgenId: X.lead });
    await handleCapiEventJob(accountA, { capiEventId: event.id }, attempt);
    expect(await failure(uploadImageForAd(asA, X.adAccount, Buffer.from('x'), 'a.png'))).toBe('invalid_choice');
    expect(await failure(duplicateAdDraft(asA, draft.id))).toBe('invalid_choice');
    expect(calls.list).toEqual([]);
    expect(await q('SELECT status, last_error_code FROM meta_ad_drafts WHERE id=$1', [draft.id])).toEqual([{ status: 'failed', last_error_code: 'not_connected' }]);
    expect(await q('SELECT status FROM meta_ad_changes WHERE id=$1', [change.id])).toEqual([{ status: 'failed' }]);
    expect(await q('SELECT status, skip_reason FROM capi_events WHERE id=$1', [event.id])).toEqual([{ status: 'skipped', skip_reason: 'no_connection' }]);
  });

  it('syncs each login with its own token and keeps the cached rows of the other', async () => {
    await handleAdObjectsSyncJob(accountA);
    await handleInsightsSyncJob(accountA, {});
    await handleLeadsSyncJob(accountA, {});
    for (const [, target, token] of calls.list) expect([target, token.split('-')[0]]).toEqual([target, [X.adAccount, X.page, `6${X.page}`].includes(target) ? 'first' : 'second']);
    expect(used()).toEqual(['first-page', 'first-user', 'second-page', 'second-user']);
    expect(await q("SELECT object_id, connection_id::text AS id FROM meta_ad_objects WHERE account_id=$1 ORDER BY object_id", [accountA]))
      .toEqual([{ object_id: X.campaign, id: first }, { object_id: Y.campaign, id: second }]);
    await handleLeadgenFetchJob(accountA, { leadgenId: X.lead });
    await handleLeadgenFetchJob(accountA, { leadgenId: Y.lead });
    expect(calls.list).toEqual([['lead', X.lead, 'first-page'], ['lead', Y.lead, 'second-page']]);
  });

  it('an expired token of one login leaves the other working', async () => {
    calls.expired = 'first-user';
    await handleInsightsSyncJob(accountA, {});
    expect(await q('SELECT status, insights_synced_at IS NOT NULL AS synced FROM meta_ad_connections WHERE account_id=$1 ORDER BY created_at', [accountA]))
      .toEqual([{ status: 'token_invalid', synced: false }, { status: 'active', synced: true }]);
    expect(await failure(requestAdCreate(asA, input(X.adAccount)))).toBe('token_invalid');
    expect(await failure(requestAdCreate(asA, input(Y.adAccount)))).toBe('resolved');
  });

  it('the view of campaigns says what may be done by a login that works, not by an expired or limited first one', async () => {
    const may = async (adAccount: string | null = null) => { const v = await getAdManageView(asA, adAccount); return [v.createMissingScopes.length, v.missingScopes.length, v.pageName]; };
    await q("UPDATE meta_ad_connections SET page_name=CASE WHEN id=$2 THEN 'One' ELSE 'Two' END WHERE account_id=$1", [accountA, first]);
    expect(await may()).toEqual([0, 0, 'One']);
    await q("UPDATE meta_ad_connections SET status='token_invalid', scopes='{ads_read}' WHERE id=$1", [first]);
    expect(await may()).toEqual([0, 0, 'Two']);
    await q("UPDATE meta_ad_connections SET status='active' WHERE id=$1", [first]);
    expect(await may()).toEqual([0, 0, 'Two']);
    // One ad account shown: its own login.
    expect((await may(X.adAccount))[2]).toBe('One');
    expect((await may(X.adAccount))[0]).toBeGreaterThan(0);
    await q("UPDATE meta_ad_connections SET status='token_invalid' WHERE account_id=$1", [accountA]);
    expect((await may())[2]).toBe('One');
  });

  it('after a reconnect the new login goes on with the same ad account', async () => {
    const draft = await requestAdCreate(asA, input(X.adAccount));
    await q("UPDATE meta_ad_connections SET status='disconnected', user_token_enc='', page_token_enc='' WHERE id=$1", [first]);
    await q('UPDATE meta_ad_accounts SET connection_id=$1 WHERE account_id=$2 AND ad_account_id=$3', [second, accountA, X.adAccount]);
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(used()).toEqual(['second-user']);
  });

  it('an ad account stays with the live login that holds it; rows of an ended one go', async () => {
    const take = () => worker((tx) => setPrimaryAdAccountTx(tx, accountA, { connectionId: second, adAccountId: X.adAccount, name: null, currency: 'INR', businessId: null, userId: adminA }));
    expect(await failure(take())).toBe('invalid_choice');
    expect(await q('SELECT connection_id::text AS id, is_primary FROM meta_ad_accounts WHERE ad_account_id=$1', [X.adAccount])).toEqual([{ id: first, is_primary: true }]);
    await q("UPDATE meta_ad_connections SET status='disconnected' WHERE id=$1", [first]);
    expect(await failure(take())).toBe('resolved');
    expect(await q('SELECT connection_id::text AS id, is_primary FROM meta_ad_accounts WHERE ad_account_id=$1', [X.adAccount])).toEqual([{ id: second, is_primary: true }]);
  });

  it('keeps the daily limit on every login, and another workspace sees none of them', async () => {
    await setBudgetCap(asA, 500);
    for (const ids of [X, Y]) expect(await failure(requestAdCreate(asA, input(ids.adAccount)))).toBe('over_budget_cap');
    expect(await failure(requestAdCreate(asB, input(X.adAccount)))).toBe('not_connected');
    for (const of of ['first', { adAccountId: X.adAccount }, { connectionId: first }] as const)
      expect(await withTenant({ accountId: accountB, role: 'owner' }, (tx) => loadActiveConnectionTx(tx, accountB, of), getWorkerPrisma())).toBeNull();
    expect(calls.list).toEqual([]);
  });

  const rows = () => q(`SELECT id::text AS id, status, meta_user_id, max_daily_budget_minor::text AS cap, capi_auto_lead FROM meta_ad_connections
    WHERE account_id=$1 ORDER BY created_at, id`, [accountA]);
  const primary = async () => (await q('SELECT ad_account_id FROM meta_ad_accounts WHERE account_id=$1 AND is_primary', [accountA])).map((r) => r.ad_account_id);

  it('connects a further login with its own ad account and Page; what another login holds is refused', async () => {
    await setBudgetCap(asA, 700);
    expect((await startConnection(asA, 'third')).status).toBe('pending');
    expect((await listConnections(asA)).map((c) => c.status)).toEqual(['active', 'active', 'pending']);
    expect((await listChoices(asA)).adAccounts.map((a) => a.id)).toEqual([Z.adAccount, X.adAccount]);
    expect(await failure(finishConnection(asA, { adAccountId: X.adAccount, pageId: Z.page }))).toBe('invalid_choice');
    expect(await failure(finishConnection(asA, { adAccountId: Z.adAccount, pageId: Y.page }))).toBe('page_in_use');
    const third = await finishConnection(asA, { adAccountId: Z.adAccount, pageId: Z.page });
    expect(third).toMatchObject({ status: 'active', adAccountId: Z.adAccount, pageId: Z.page });
    expect(JSON.stringify(third)).not.toMatch(/third-|5003/);
    expect(await primary()).toEqual([X.adAccount]);
    expect((await rows()).map((r) => r.cap)).toEqual(['700', '700', '700']);
    expect((await listLinkedAdAccounts(asA)).map((a) => [a.adAccountId, a.connectionId])).toEqual([[X.adAccount, first], [Y.adAccount, second], [Z.adAccount, third.id]]);
    expect(await listConnections(asB)).toEqual([]);
  });

  it('a login in another currency takes no number over and spends nothing new before it has its own', async () => {
    await setBudgetCap(asA, 2000);
    calls.usd = Z.adAccount;
    const draft = await requestAdCreate(asA, input(Y.adAccount));
    await startConnection(asA, 'third');
    await setBudgetCap(asA, 3000); // also while it is being connected: that is the other currency's number
    const third = await finishConnection(asA, { adAccountId: Z.adAccount, pageId: Z.page });
    expect((await rows()).map((r) => r.cap)).toEqual(['3000', '3000', null]);
    expect((await getAdManageView(asA)).limits).toEqual([{ currency: 'INR', maxDailyBudget: 3000, needed: false }, { currency: 'USD', maxDailyBudget: null, needed: true }]);
    await q(`INSERT INTO meta_ad_objects(account_id,connection_id,ad_account_id,level,object_id,name,status,daily_budget_minor)
      VALUES($1,$2,$3,'campaign',$4,'C','PAUSED',1000),($1,$2,$3,'campaign',$5,'D','ACTIVE',1000)`, [accountA, third.id, Z.adAccount, `77${seed}`, `78${seed}`]);
    const change = (objectId: string, field: 'status' | 'daily_budget', value: string) => failure(requestAdChange(asA, { objectId, field, value }));
    expect(await failure(requestAdCreate(asA, input(Z.adAccount)))).toBe('limit_needed');
    expect(await change(`77${seed}`, 'status', 'ACTIVE')).toBe('limit_needed');
    expect(await change(`78${seed}`, 'daily_budget', '1001')).toBe('limit_needed');
    expect([await change(`78${seed}`, 'daily_budget', '900'), await change(`78${seed}`, 'status', 'PAUSED')]).toEqual(['resolved', 'resolved']);
    // An accepted draft whose ad account came to this login is not sent either; the other login works on.
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(used()).toEqual(['second-user']);
    const moved = await requestAdCreate(asA, input(Y.adAccount));
    await q('UPDATE meta_ad_drafts SET ad_account_id=$2 WHERE id=$1', [moved.id, Z.adAccount]);
    await handleAdCreateJob(accountA, { draftId: moved.id }, attempt);
    expect(calls.list).toEqual([]);
    expect(await q('SELECT status, last_error_code FROM meta_ad_drafts WHERE id=$1', [moved.id])).toEqual([{ status: 'failed', last_error_code: 'limit_needed' }]);
    // The need lasts while any login has a limit, and ends with the last of them.
    await disconnect(asA, first);
    expect(await failure(requestAdCreate(asA, input(Z.adAccount)))).toBe('limit_needed');
    await disconnect(asA, second);
    expect(await failure(requestAdCreate(asA, input(Z.adAccount)))).toBe('resolved');
    expect(await getAdManageView(asA)).not.toHaveProperty('limits');
  });

  it('each currency has its own number, and it is never guessed which one is meant', async () => {
    await q("UPDATE meta_ad_connections SET ad_account_currency='USD' WHERE id=$1", [second]);
    await q("UPDATE meta_ad_accounts SET currency='USD' WHERE ad_account_id=$1", [Y.adAccount]);
    expect(await failure(setBudgetCap(asA, 500))).toBe('invalid_request');
    expect(await failure(setBudgetCap(asA, 500, 'EUR'))).toBe('invalid_request');
    expect(await failure(setBudgetCap(asB, 500, 'USD'))).toBe('not_connected');
    await setBudgetCap(asA, 500, 'INR');
    expect((await rows()).map((r) => r.cap)).toEqual(['500', null]);
    expect(await failure(requestAdCreate(asA, input(Y.adAccount)))).toBe('limit_needed');
    await setBudgetCap(asA, 5000, 'USD');
    expect((await rows()).map((r) => r.cap)).toEqual(['500', '5000']);
    expect([await failure(requestAdCreate(asA, input(X.adAccount))), await failure(requestAdCreate(asA, input(Y.adAccount)))]).toEqual(['over_budget_cap', 'resolved']);
  });

  it('the limit is the one of the currency that is spent, also for a further ad account of a login', async () => {
    const ownCampaign = `77${seed}`;
    await q("INSERT INTO meta_ad_accounts(account_id,connection_id,ad_account_id,currency,is_primary) VALUES($1,$2,$3,'USD',false)", [accountA, first, extra]);
    await q("INSERT INTO meta_ad_objects(account_id,connection_id,ad_account_id,level,object_id,name,status,daily_budget_minor) VALUES($1,$2,$3,'campaign',$4,'C','PAUSED',1000)", [accountA, first, extra, ownCampaign]);
    const change = (field: 'status' | 'daily_budget', value: string) => failure(requestAdChange(asA, { objectId: ownCampaign, field, value }));
    const create = (adAccount: string) => failure(requestAdCreate(asA, input(adAccount)));
    const source = await requestAdCreate(asA, input(extra)); // no limit yet
    const waiting = await requestAdCreate(asA, input(extra));
    await setBudgetCap(asA, 500000);
    expect([await create(extra), await change('status', 'ACTIVE'), await change('daily_budget', '1001'), await failure(duplicateAdDraft(asA, source.id))]).toEqual(Array(4).fill('limit_needed'));
    expect([await change('daily_budget', '900'), await create(X.adAccount), await create(Y.adAccount)]).toEqual(Array(3).fill('resolved'));
    await handleAdCreateJob(accountA, { draftId: waiting.id }, attempt);
    expect(calls.list).toEqual([]);
    expect(await q('SELECT status, last_error_code FROM meta_ad_drafts WHERE id=$1', [waiting.id])).toEqual([{ status: 'failed', last_error_code: 'limit_needed' }]);
    // A number named for a currency no connected ad account has is not stored as another one's.
    expect(await failure(setBudgetCap(asA, 5, 'EUR'))).toBe('invalid_request');
    expect((await rows()).map((r) => r.cap)).toEqual(['500000', '500000']);
    // Switch off: the login's own number, as before.
    process.env.META_ADS_MULTI_LOGIN_ENABLED = '';
    expect(await create(extra)).toBe('resolved');
    process.env.META_ADS_MULTI_LOGIN_ENABLED = 'true';
    // Another login with that currency as its main one: its number counts here too.
    await q("UPDATE meta_ad_connections SET ad_account_currency='USD' WHERE id=$1", [second]);
    await q("UPDATE meta_ad_accounts SET currency='USD' WHERE ad_account_id=$1", [Y.adAccount]);
    await setBudgetCap(asA, 900, 'USD');
    expect([await create(extra), await change('status', 'ACTIVE'), await create(X.adAccount)]).toEqual(['over_budget_cap', 'over_budget_cap', 'resolved']);
    await setBudgetCap(asA, 1000, 'USD');
    expect([await create(extra), await change('status', 'ACTIVE')]).toEqual(['resolved', 'resolved']);
  });

  it('a currency that only a further ad account has gets, changes and loses its own limit', async () => {
    const [campaign, other] = [`77${seed}`, `79${seed}`];
    await q("INSERT INTO meta_ad_accounts(account_id,connection_id,ad_account_id,currency,is_primary) VALUES($1,$2,$3,'USD',false)", [accountA, first, extra]);
    await q("INSERT INTO meta_ad_objects(account_id,connection_id,ad_account_id,level,object_id,name,status,daily_budget_minor) VALUES($1,$2,$3,'campaign',$4,'C','PAUSED',1000)", [accountA, first, extra, campaign]);
    const create = (adAccount: string) => failure(requestAdCreate(asA, input(adAccount)));
    const limits = async () => (await getAdManageView(asA)).limits?.map((l) => [l.currency, l.maxDailyBudget, l.needed]);
    const resume = async () => {
      const change = await requestAdChange(asA, { objectId: campaign, field: 'status', value: 'ACTIVE' });
      return async () => { await handleAdChangeJob(accountA, { changeId: change.id }, attempt); return (await q('SELECT status FROM meta_ad_changes WHERE id=$1', [change.id]))[0].status; };
    };
    expect(await limits()).toEqual([['INR', null, false], ['USD', null, false]]);
    // Asked for without any limit; then only rupees get one: refused, and not sent either.
    const queued = await resume();
    await setBudgetCap(asA, 500000, 'INR');
    expect(await limits()).toEqual([['INR', 500000, false], ['USD', null, true]]);
    expect([await create(extra), await queued()]).toEqual(['limit_needed', 'failed']);
    expect(calls.list).toEqual([]);
    // Its own number: of its currency, not the rupees; the logins' numbers stay.
    await setBudgetCap(asA, 900, 'USD');
    expect([await create(extra), await create(X.adAccount), await create(Y.adAccount)]).toEqual(['over_budget_cap', 'resolved', 'resolved']);
    await setBudgetCap(asA, 1000, 'USD');
    expect(await limits()).toEqual([['INR', 500000, false], ['USD', 1000, false]]);
    expect((await rows()).map((r) => r.cap)).toEqual(['500000', '500000']);
    expect([await create(extra), await (await resume())()]).toEqual(['resolved', 'applied']);
    expect(used()).toEqual(['first-user']);
    expect(await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='meta_ads.budget_cap' ORDER BY created_at DESC LIMIT 1", [accountA]))
      .toEqual([{ metadata: { from: 900, to: 1000, currency: 'USD' } }]);
    // Nobody else's business, and no number without an ad account of that currency.
    expect(await failure(setBudgetCap({ ...asA, role: 'agent' }, 5, 'USD'))).toBe('forbidden');
    expect(await failure(setBudgetCap(asB, 5, 'USD'))).toBe('not_connected');
    expect(await withTenant({ accountId: accountB, role: 'owner' }, (tx) => currencyLimitsTx(tx, accountB))).toEqual([]);
    expect(await failure(setBudgetCap(asA, 5, 'EUR'))).toBe('invalid_request');
    // Switch off: only the logins' own currencies, as before.
    process.env.META_ADS_MULTI_LOGIN_ENABLED = '';
    expect(await failure(setBudgetCap(asA, 5, 'USD'))).toBe('invalid_request');
    expect(await limits()).toBeUndefined();
    expect(await create(extra)).toBe('resolved');
    process.env.META_ADS_MULTI_LOGIN_ENABLED = 'true';
    // Another ad account of the currency has the same number, also once the first one is gone.
    vi.mocked(listAdAccounts).mockResolvedValueOnce([{ id: other, name: null, currency: 'USD', businessId: null }]);
    await addAdAccount(asA, other, first);
    await removeAdAccount(asA, extra);
    await q("DELETE FROM meta_ad_objects WHERE ad_account_id=$1", [extra]);
    expect(await limits()).toEqual([['INR', 500000, false], ['USD', 1000, false]]);
    // A login with that currency as its main one takes the number over, and the further ad account keeps it after that login.
    calls.usd = Z.adAccount;
    await q("UPDATE meta_ad_connections SET meta_user_id=CASE WHEN id=$2 THEN '5001' ELSE '5002' END WHERE account_id=$1", [accountA, first]);
    await startConnection(asA, 'third');
    const third = await finishConnection(asA, { adAccountId: Z.adAccount, pageId: Z.page });
    expect((await rows()).map((r) => r.cap)).toEqual(['500000', '500000', '1000']);
    await setBudgetCap(asA, 800, 'USD');
    await disconnect(asA, third.id);
    expect(await limits()).toEqual([['INR', 500000, false], ['USD', 800, false]]);
    // Clearing, in either order: the other one's number goes on counting, and after the last one nobody waits.
    for (const [one, two] of [['INR', 'USD'], ['USD', 'INR']] as const) {
      await setBudgetCap(asA, 5000, 'INR');
      await setBudgetCap(asA, 5000, 'USD');
      await setBudgetCap(asA, null, one);
      expect((await limits())?.find(([currency]) => currency === one)).toEqual([one, null, true]);
      await setBudgetCap(asA, null, two);
      expect(await limits()).toEqual([['INR', null, false], ['USD', null, false]]);
    }
    // First of all a number for the further one: the logins need theirs.
    await setBudgetCap(asA, 5000, 'USD');
    expect([await create(X.adAccount), await create(Y.adAccount)]).toEqual(['limit_needed', 'limit_needed']);
  });

  it('when the last limit goes, with its login or its further ad account, no ad account waits for one any more', async () => {
    const dollars = async () => {
      await q("UPDATE meta_ad_connections SET ad_account_currency='USD' WHERE id=$1", [second]);
      await q("UPDATE meta_ad_accounts SET currency='USD' WHERE ad_account_id=$1", [Y.adAccount]);
    };
    const create = (adAccount: string) => failure(requestAdCreate(asA, input(adAccount)));
    const needed = async () => (await q("SELECT budget_cap_needed AS n FROM meta_ad_connections WHERE account_id=$1 AND status<>'disconnected' ORDER BY created_at", [accountA])).map((r) => r.n);
    await dollars();
    // A limit only a further ad account has goes with that ad account; the workspace next door is left alone.
    await q("INSERT INTO meta_ad_accounts(account_id,connection_id,ad_account_id,currency,is_primary) VALUES($1,$2,$3,'EUR',false)", [accountA, second, extra]);
    await setBudgetCap(asA, 900, 'EUR');
    expect([await needed(), await create(X.adAccount), await create(Y.adAccount)]).toEqual([[true, true], 'limit_needed', 'limit_needed']);
    await removeAdAccount(asA, extra);
    expect([await needed(), await create(X.adAccount), await create(Y.adAccount)]).toEqual([[false, false], 'resolved', 'resolved']);
    // Stored by code from before: clearing frees it, though there is no number to clear.
    await q('UPDATE meta_ad_connections SET budget_cap_needed=true WHERE id=$1', [second]);
    expect(await create(Y.adAccount)).toBe('limit_needed');
    await setBudgetCap(asA, null, 'INR');
    expect([await needed(), await create(Y.adAccount)]).toEqual([[false, false], 'resolved']);
    // With its login, and also with the switch off.
    await setBudgetCap(asA, 500000, 'INR');
    expect(await create(Y.adAccount)).toBe('limit_needed');
    process.env.META_ADS_MULTI_LOGIN_ENABLED = '';
    expect(await create(Y.adAccount)).toBe('limit_needed');
    await disconnect(asA, first);
    expect([await needed(), await create(Y.adAccount)]).toEqual([[false], 'resolved']);
    process.env.META_ADS_MULTI_LOGIN_ENABLED = 'true';
    expect(await create(Y.adAccount)).toBe('resolved');
  });

  it('a first limit and a login being finished never miss each other, whichever comes first', async () => {
    calls.usd = Z.adAccount;
    await q("UPDATE meta_ad_connections SET meta_user_id=CASE WHEN id=$2 THEN '5001' ELSE '5002' END WHERE account_id=$1", [accountA, first]);
    const waiting = async (n: number, or: () => boolean = () => false) => {
      for (let i = 0; i < 200; i++) {
        if (or() || (await q('SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted'))[0].n >= n) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('nobody waits');
    };
    const finish = () => finishConnection(asA, { adAccountId: Z.adAccount, pageId: Z.page });
    const check = async () => {
      expect((await rows()).map((r) => r.cap)).toEqual(['500', '500', null]);
      // Stored, too: it has to outlive the logins with the number, and holds with the switch off.
      expect((await q('SELECT budget_cap_needed AS n FROM meta_ad_connections WHERE account_id=$1 ORDER BY created_at', [accountA])).map((r) => r.n)).toEqual([false, false, true]);
      expect(await failure(requestAdCreate(asA, input(Z.adAccount)))).toBe('limit_needed');
    };
    // The limit first: it waits for a row after it has read which logins there are.
    await q('BEGIN');
    await q('SELECT 1 FROM meta_ad_connections WHERE id=$1 FOR UPDATE', [first]);
    const limit = setBudgetCap(asA, 500);
    await waiting(1);
    let done = false;
    const login = startConnection(asA, 'third').then(finish).finally(() => { done = true; });
    await waiting(2, () => done);
    await q('COMMIT');
    await Promise.all([limit, login]);
    await check();
    // The login first: it waits for its Page, with its own row not finished yet.
    await q('DELETE FROM meta_ad_accounts WHERE ad_account_id=$1', [Z.adAccount]);
    await q('DELETE FROM meta_ad_drafts WHERE account_id=$1', [accountA]);
    await q('DELETE FROM meta_ad_connections WHERE account_id=$1 AND NOT id = ANY($2::uuid[])', [accountA, [first, second]]);
    await setBudgetCap(asA, null);
    await startConnection(asA, 'third');
    await q('BEGIN');
    await q('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`meta-lead-page:${Z.page}`]);
    const finishing = finish();
    await waiting(1);
    const late = setBudgetCap(asA, 500).catch((e) => e);
    await waiting(2);
    await q('COMMIT');
    await finishing;
    // By now there are two currencies, so the number without one is refused instead of being given to the new login as well.
    expect(await late).toMatchObject({ code: 'invalid_request' });
    await setBudgetCap(asA, 500, 'INR');
    await check();
  });

  it('clearing the limits of all currencies, in either order, leaves none blocked', async () => {
    await q("UPDATE meta_ad_connections SET ad_account_currency='USD' WHERE id=$1", [second]);
    await q("UPDATE meta_ad_accounts SET currency='USD' WHERE ad_account_id=$1", [Y.adAccount]);
    const both = async () => [await failure(requestAdCreate(asA, input(X.adAccount))), await failure(requestAdCreate(asA, input(Y.adAccount)))];
    for (const [one, other, left] of [['INR', 'USD', ['limit_needed', 'resolved']], ['USD', 'INR', ['resolved', 'limit_needed']]] as const) {
      await setBudgetCap(asA, 5000, 'INR');
      await setBudgetCap(asA, 5000, 'USD');
      await setBudgetCap(asA, null, one);
      expect(await both()).toEqual(left);
      await setBudgetCap(asA, null, other);
      expect(await both()).toEqual(['resolved', 'resolved']);
    }
    // The same when the other currency never had a number.
    await setBudgetCap(asA, 5000, 'INR');
    expect(await both()).toEqual(['resolved', 'limit_needed']);
    await setBudgetCap(asA, null, 'INR');
    expect(await both()).toEqual(['resolved', 'resolved']);
  });

  it('a resume or raise asked for before the limit is not sent once its currency needs one; pausing and lowering are', async () => {
    await q("UPDATE meta_ad_connections SET ad_account_currency='USD' WHERE id=$1", [second]);
    await q("UPDATE meta_ad_accounts SET currency='USD' WHERE ad_account_id=$1", [Y.adAccount]);
    const objects = ['a', 'b', 'c', 'd'].map((_, i) => `77${seed}${i}`);
    for (const [i, id] of objects.entries()) await q("INSERT INTO meta_ad_objects(account_id,connection_id,ad_account_id,level,object_id,name,status,daily_budget_minor) VALUES($1,$2,$3,'campaign',$4,'C',$5,1000)", [accountA, second, Y.adAccount, id, i ? 'ACTIVE' : 'PAUSED']);
    const asked = [];
    for (const [i, field, value] of [[0, 'status', 'ACTIVE'], [1, 'daily_budget', '1001'], [2, 'daily_budget', '900'], [3, 'status', 'PAUSED']] as const)
      asked.push((await requestAdChange(asA, { objectId: objects[i], field, value })).id);
    const own = await requestAdChange(asA, { objectId: X.campaign, field: 'daily_budget', value: '1200' });
    await setBudgetCap(asA, 5000, 'INR');
    for (const changeId of [...asked, own.id]) await handleAdChangeJob(accountA, { changeId }, attempt);
    expect(calls.list).toEqual([['update', objects[2], 'second-user'], ['update', objects[3], 'second-user'], ['update', X.campaign, 'first-user']]);
    const status = new Map((await q('SELECT id::text AS id, status FROM meta_ad_changes WHERE account_id=$1', [accountA])).map((r) => [r.id, r.status]));
    expect([...asked, own.id].map((id) => status.get(id))).toEqual(['failed', 'failed', 'applied', 'applied', 'applied']);
  });

  it('a raise, resume, longer run or ad asked for before the limit was lowered is measured with the limit of now, and says why it was stopped', async () => {
    const [campaign, adset, total] = [`77${seed}`, `78${seed}`, `79${seed}`];
    await q(`INSERT INTO meta_ad_objects(account_id,connection_id,ad_account_id,level,object_id,campaign_id,name,status,daily_budget_minor,lifetime_budget_minor,end_time) VALUES
      ($1,$2,$3,'campaign',$4,NULL,'C','ACTIVE',1000,NULL,NULL), ($1,$2,$3,'adset',$5,$4,'S','PAUSED',NULL,NULL,NULL),
      ($1,$2,$3,'adset',$6,NULL,'T','ACTIVE',NULL,1000,now() + interval '30 hours')`, [accountA, first, X.adAccount, campaign, adset, total]);
    const changes = [[X.campaign, 'daily_budget', '1001'], [adset, 'status', 'ACTIVE'], [total, 'lifetime_budget', '1990'], [campaign, 'status', 'PAUSED']] as const;
    const run = async (cap: number | null) => {
      const asked: string[] = [];
      for (const [objectId, field, value] of changes) asked.push((await requestAdChange(asA, { objectId, field, value })).id);
      const ad = await requestAdCreate(asA, input(X.adAccount));
      await setBudgetCap(asA, cap);
      calls.list.length = 0;
      for (const changeId of asked) await handleAdChangeJob(accountA, { changeId }, attempt);
      await handleAdCreateJob(accountA, { draftId: ad.id }, attempt);
      const view = new Map((await getAdManageView(asA)).changes.map((c) => [c.id, c]));
      return { stopped: asked.map((id) => [view.get(id)!.status, view.get(id)!.overLimit ?? false, view.get(id)!.lastErrorCode]),
        ad: (await q('SELECT status, step, last_error_code FROM meta_ad_drafts WHERE id=$1', [ad.id]))[0], sent: calls.list.splice(0).map(([what, target]) => [what, target]) };
    };
    const over = ['failed', true, null];
    // The ad set has no budget of its own: its campaign's counts. Pausing always goes out. Alike with the switch off.
    for (const several of ['true', '']) {
      process.env.META_ADS_MULTI_LOGIN_ENABLED = several;
      await setBudgetCap(asA, null);
      await q("UPDATE meta_ad_objects SET status='ACTIVE' WHERE object_id=$1", [campaign]);
      expect(await run(900)).toEqual({ stopped: [over, over, over, ['applied', false, null]], sent: [['update', campaign]],
        ad: { status: 'failed', step: 'campaign', last_error_code: 'over_budget_cap' } });
    }
    // Still inside the limit of now: all are sent.
    await setBudgetCap(asA, null);
    await q("UPDATE meta_ad_objects SET status='ACTIVE' WHERE object_id=$1", [campaign]);
    const sent = await run(1001);
    expect(sent.stopped).toEqual(Array(4).fill(['applied', false, null]));
    expect([sent.ad.status, sent.sent.length]).toEqual(['created', 8]);
    // Lowered after the campaign was made: no ad set follows.
    await setBudgetCap(asA, null);
    const late = await requestAdCreate(asA, input(X.adAccount));
    vi.mocked(createCampaign).mockImplementationOnce(async () => { await setBudgetCap(asA, 900); return { id: `85${seed}` }; });
    await handleAdCreateJob(accountA, { draftId: late.id }, attempt);
    expect(calls.list).toEqual([]);
    expect(await q('SELECT status, step, last_error_code FROM meta_ad_drafts WHERE id=$1', [late.id])).toEqual([{ status: 'failed', step: 'adset', last_error_code: 'over_budget_cap' }]);
    // Not among the synced ads any more: nothing to compare the limit with, so a resume is not sent.
    await setBudgetCap(asA, null);
    await q("UPDATE meta_ad_objects SET status='PAUSED' WHERE object_id=$1", [campaign]);
    const gone = await requestAdChange(asA, { objectId: campaign, field: 'status', value: 'ACTIVE' });
    await setBudgetCap(asA, 5000);
    await q('DELETE FROM meta_ad_objects WHERE object_id=$1', [campaign]);
    await handleAdChangeJob(accountA, { changeId: gone.id }, attempt);
    expect(calls.list).toEqual([]);
    expect(await q('SELECT status FROM meta_ad_changes WHERE id=$1', [gone.id])).toEqual([{ status: 'failed' }]);
  });

  it('two connects at once leave one pending login', async () => {
    await Promise.all([startConnection(asA, 'third'), startConnection(asA, 'third')]);
    expect((await rows()).map((r) => r.status)).toEqual(['active', 'active', 'pending']);
  });

  it('the same Facebook user renews its login instead of getting a second one', async () => {
    await q("UPDATE meta_ad_connections SET status='token_invalid', last_error_code='190' WHERE id=$1", [first]);
    expect(await failure(startConnection(asA, 'stripped'))).toBe('invalid_choice');
    expect((await rows()).map((r) => r.status)).toEqual(['token_invalid', 'active']);
    expect(await startConnection(asA, 'first')).toMatchObject({ id: first, status: 'active', lastErrorCode: null, adAccountId: X.adAccount, pageId: X.page });
    expect((await rows()).map((r) => [r.id, r.status, r.meta_user_id])).toEqual([[first, 'active', '5001'], [second, 'active', '5002']]);
    expect((await worker((tx) => loadActiveConnectionTx(tx, accountA, { connectionId: first })))?.pageToken).toBe('first-new-page');
    expect((await worker((tx) => loadActiveConnectionTx(tx, accountA, { connectionId: second })))?.pageToken).toBe('second-page');
  });

  it('a stored login whose user Meta cannot tell stops a further one', async () => {
    await q('UPDATE meta_ad_connections SET user_token_enc=$2 WHERE id=$1', [second, encrypt('unknown-user')]);
    expect(await failure(startConnection(asA, 'third'))).toBe('token_invalid');
    expect(await rows()).toHaveLength(2);
  });

  it('switch off, or the index of before still there: one login as before, and the connected ones stay', async () => {
    await startConnection(asA, 'third');
    process.env.META_ADS_MULTI_LOGIN_ENABLED = '';
    expect(await failure(finishConnection(asA, { adAccountId: Z.adAccount, pageId: Z.page }))).toBe('already_connected');
    expect(await failure(startConnection(asA, 'third'))).toBe('already_connected');
    expect((await listConnections(asA)).map((c) => c.id).slice(0, 2)).toEqual([first, second]);
    // Two are still connected: each ad account says whose it is, so Settings can list it there. With one, nothing new is sent.
    expect((await listLinkedAdAccounts(asA))[0]).toMatchObject({ connectionId: first });
    await q("UPDATE meta_ad_connections SET status='disconnected' WHERE id=$1", [second]);
    const alone = await listLinkedAdAccounts(asA);
    await q("UPDATE meta_ad_connections SET status='active' WHERE id=$1", [second]);
    expect(alone.length).toBeGreaterThan(0);
    for (const account of alone) expect(account).not.toHaveProperty('connectionId');
    await q('DELETE FROM meta_ad_connections WHERE account_id=$1 AND status=\'pending\'', [accountA]);
    await disconnect(asA, second);
    await q(ONE_LIVE);
    try {
      process.env.META_ADS_MULTI_LOGIN_ENABLED = 'true';
      expect(await failure(startConnection(asA, 'third'))).toBe('already_connected');
      expect((await rows()).map((r) => r.status)).toEqual(['active', 'disconnected']);
    } finally {
      await q('DROP INDEX meta_ad_connections_one_live');
    }
  });

  it('connecting never mixes two sign-ins: whoever signs in during the Meta calls stops the other, with the switch on or off', async () => {
    const choice = { adAccountId: Z.adAccount, pageId: Z.page };
    const stored = async (account: string) => (await q("SELECT status, meta_user_id, user_token_enc, page_token_enc FROM meta_ad_connections WHERE account_id=$1 AND ad_account_id IS DISTINCT FROM $2 AND ad_account_id IS DISTINCT FROM $3 ORDER BY created_at", [account, X.adAccount, Y.adAccount]))
      .map((r) => [r.status, r.meta_user_id, decrypt(r.user_token_enc), r.page_token_enc && decrypt(r.page_token_enc)]);
    const meanwhile = (work: () => Promise<unknown>) => vi.mocked(listPages).mockImplementationOnce(async () => { await work(); return [{ id: Z.page, name: 'Z', accessToken: 'third-new-page' }]; });
    for (const [actor, on] of [[asA, 'true'], [asB, '']] as const) {
      process.env.META_ADS_MULTI_LOGIN_ENABLED = on;
      await startConnection(actor, 'third');
      meanwhile(() => startConnection(actor, 'other'));
      expect(await failure(finishConnection(actor, choice))).toBe('start_again');
      expect(await stored(actor.accountId)).toEqual([['pending', '5004', 'other-user', '']]);
      // Both finish at once: one wins, the other is told.
      meanwhile(() => finishConnection(actor, choice));
      expect(await failure(finishConnection(actor, choice))).toBe('start_again');
      expect(await stored(actor.accountId)).toEqual([['active', '5004', 'other-user', 'other-new-page']]);
      // The other order: the finished login stays as it is when someone else signs in after it.
      expect(await failure(startConnection(actor, 'third'))).toBe(on ? 'resolved' : 'already_connected');
      expect((await stored(actor.accountId))[0]).toEqual(['active', '5004', 'other-user', 'other-new-page']);
      await q('DELETE FROM meta_ad_accounts WHERE account_id=$1 AND ad_account_id=$2', [actor.accountId, Z.adAccount]);
      await q("DELETE FROM meta_ad_connections WHERE account_id=$1 AND (status='pending' OR ad_account_id=$2)", [actor.accountId, Z.adAccount]);
    }
  });

  it('a login that was never finished hides nothing and blocks nothing', async () => {
    await setBudgetCap(asA, 700);
    await disconnect(asA, second);
    await startConnection(asA, 'third');
    await q("UPDATE meta_ad_connections SET scopes='{}' WHERE account_id=$1 AND status='pending'", [accountA]);
    expect(await getAdManageView(asA)).toMatchObject({ maxDailyBudget: 700, currency: 'INR', missingScopes: [] });
    expect(await updateCapiSettings(asA, { capiAutoLead: true })).toMatchObject({ id: first, capiAutoLead: true });
    expect(await failure(listAvailableAdAccounts(asA))).toBe('resolved');
    expect(await disconnect(asA)).toMatchObject({ id: first });
    // Alone it is still the one that is cancelled.
    expect((await rows()).map((r) => r.status)).toEqual(['disconnected', 'disconnected', 'pending']);
    await disconnect(asA);
    expect((await rows()).map((r) => r.status)).toEqual(['disconnected', 'disconnected', 'disconnected']);
  });

  it('a token refused after its login was renewed ends nothing', async () => {
    await addPage(asA, P.page, second);
    const draft = await requestAdCreate(asA, input(X.adAccount));
    const change = await requestAdChange(asA, { objectId: X.campaign, field: 'name', value: 'New' });
    const renew = (name: string) => async () => { await startConnection(asA, name); };
    const jobs: [string, () => Promise<unknown>, string?][] = [
      ['objects', () => handleAdObjectsSyncJob(accountA)], ['insights', () => handleInsightsSyncJob(accountA, {})],
      ['leads', () => handleLeadsSyncJob(accountA, {})], ['lead', () => handleLeadgenFetchJob(accountA, { leadgenId: X.lead })],
      ['create', () => handleAdCreateJob(accountA, { draftId: draft.id }, attempt)], ['change', () => handleAdChangeJob(accountA, { changeId: change.id }, attempt)],
      ['further Page', () => handleLeadsSyncJob(accountA, { connectionId: second, since: 1, formId: `6${P.page}`, after: null, pageId: P.page }), 'second'],
    ];
    for (const [what, run, name = 'first'] of jobs) {
      calls.during = renew(name);
      await run().catch(() => {});
      expect([what, calls.during, (await rows()).map((r) => r.status)]).toEqual([what, null, ['active', 'active']]);
    }
    expect((await listLinkedPages(asA)).map((p) => p.lastErrorCode)).toEqual([null, null, null]);
    // Without a renewal the same refusal still asks for a new sign-in.
    calls.during = async () => {};
    await handleLeadsSyncJob(accountA, {});
    expect((await rows()).map((r) => r.status)).toEqual(['token_invalid', 'active']);
  });

  it('with one number for two logins a conversion goes only through the login of the clicked ad', async () => {
    const waba = `61${seed}`;
    const [number] = await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,$4,$5,'connected') RETURNING id::text AS id", [accountA, adminA, `62${seed}`, waba, encrypt('number')]);
    await q('UPDATE meta_ad_connections SET capi_enabled=true, capi_dataset_id=$2, capi_waba_id=$3, capi_whatsapp_config_id=$4 WHERE account_id=$1', [accountA, `63${seed}`, waba, number.id]);
    const draft = await requestAdCreate(asA, input(Y.adAccount));
    await q('UPDATE meta_ad_drafts SET ad_id=$2 WHERE id=$1', [draft.id, `65${seed}`]);
    let n = 0;
    /** The login a purchase after a click on this ad is queued for; as a member and as the worker. */
    const sentBy = async (adId: string, type = 'ad') => {
      const contact = randomUUID(), key = ++n;
      await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Click',$4)", [contact, accountA, adminA, `+9170${seed.slice(2)}${String(key).padStart(2, '0')}`]);
      await q("INSERT INTO ad_referrals(account_id,contact_id,wa_message_id,whatsapp_config_id,source_id,source_type,ctwa_clid) VALUES($1,$2,$3,$4,$5,$6,'clid')", [accountA, contact, `wamid.l.${seed}.${key}`, number.id, adId, type]);
      const queue = (sourceId: string) => (tx: Parameters<typeof queueConversionEventTx>[0]) => queueConversionEventTx(tx, { accountId: accountA, eventName: 'Purchase', source: 'order', sourceId, contactId: contact });
      await withTenant(asA, queue(`m${key}`));
      await worker(queue(`w${key}`));
      const queued = await q('SELECT connection_id::text AS id FROM capi_events WHERE contact_id=$1', [contact]);
      expect([0, 2]).toContain(queued.length);
      return queued.length ? [...new Set(queued.map((r) => r.id))].join() : null;
    };
    expect([await sentBy(X.ad), await sentBy(Y.ad), await sentBy(`65${seed}`)]).toEqual([first, second, second]);
    expect([await sentBy(`66${seed}`), await sentBy(Y.ad, 'post')]).toEqual([null, null]);
    await q('UPDATE meta_ad_connections SET capi_enabled=false WHERE id=$1', [first]);
    expect(await sentBy(X.ad)).toBeNull();
    await q("UPDATE meta_ad_connections SET capi_enabled=true, status='token_invalid' WHERE id=$1", [first]);
    expect([await sentBy(X.ad), await sentBy(`66${seed}`), await sentBy(Y.ad)]).toEqual([null, null, second]);
    // One login alone: every click on its number, as before.
    await disconnect(asA, first);
    expect([await sentBy(`66${seed}`), await sentBy(Y.ad, 'post')]).toEqual([second, second]);
  });

  it('the new indexes hold, and code from before connects, refreshes and is refused as always with them there', async () => {
    const insert = (status: string, user: string | null) => q('INSERT INTO meta_ad_connections(account_id,connected_by,status,meta_user_id) VALUES($1,$2,$3,$4)', [accountA, adminA, status, user]).then(() => 'ok', (e) => e.code);
    await q("UPDATE meta_ad_connections SET meta_user_id='5001' WHERE id=$1", [first]);
    expect([await insert('token_invalid', '5001'), await insert('pending', '5001'), await insert('pending', null), await insert('disconnected', '5001')]).toEqual(['23505', 'ok', '23505', 'ok']);
    /** The connect statement of the version before, word for word. */
    const old = (token: string) => withTenant({ accountId: accountB, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`
      INSERT INTO meta_ad_connections(account_id, connected_by, status, user_token_enc, scopes)
      VALUES(${accountB}::uuid, ${adminB}::uuid, 'pending', ${token}, ${SCOPES}::text[])
      ON CONFLICT (account_id) WHERE status <> 'disconnected' DO UPDATE SET
        connected_by=EXCLUDED.connected_by, user_token_enc=EXCLUDED.user_token_enc, scopes=EXCLUDED.scopes,
        page_token_enc='', business_id=NULL, ad_account_id=NULL, ad_account_name=NULL, ad_account_currency=NULL,
        page_id=NULL, page_name=NULL, last_error_code=NULL, updated_at=now()
      WHERE meta_ad_connections.status='pending'
      RETURNING id::text AS id`, getWorkerPrisma());
    const stored = () => q('SELECT id::text AS id, status, user_token_enc AS token FROM meta_ad_connections WHERE account_id=$1 ORDER BY created_at, id', [accountB]);
    await q("UPDATE meta_ad_connections SET status='disconnected' WHERE account_id=$1", [accountA]);
    await q(ONE_LIVE);
    try {
      const [{ id }] = await old('a');
      expect(await old('b')).toEqual([{ id }]);
      expect(await stored()).toEqual([{ id, status: 'pending', token: 'b' }]);
      await q("UPDATE meta_ad_connections SET status='active' WHERE id=$1", [id]);
      expect(await old('c')).toEqual([]);
      await q("UPDATE meta_ad_connections SET status='disconnected' WHERE id=$1", [id]);
      const [again] = await old('d');
      expect(again.id).not.toBe(id);
      // Several at the very same moment: always one row. That code has no lock, so one of them may be refused by the new index
      // instead of refreshing the row; nothing is stored wrongly and the next try works.
      for (let round = 0; round < 20; round++) {
        await q('DELETE FROM meta_ad_connections WHERE account_id=$1', [accountB]);
        const ended = await Promise.allSettled(['1', '2', '3', '4'].map(old));
        expect(ended.some((e) => e.status === 'fulfilled')).toBe(true);
        for (const e of ended) if (e.status === 'rejected') expect(String(e.reason)).toMatch(/23505[^]*meta_ad_connections_one_pending/);
        expect((await stored()).map((r) => r.status)).toEqual(['pending']);
        expect(await old('5')).toHaveLength(1);
      }
    } finally {
      await q('DROP INDEX meta_ad_connections_one_live');
    }
  });

  it('disconnecting names the login and ends only that one', async () => {
    expect(await failure(disconnect(asA))).toBe('invalid_request');
    expect(await disconnect(asB, first)).toBeNull();
    expect(await disconnect(asA, randomUUID())).toBeNull();
    await q('UPDATE meta_ad_connections SET page_subscribed_at=now() WHERE account_id=$1', [accountA]);
    expect(await disconnect(asA, first)).toMatchObject({ id: first, status: 'disconnected' });
    expect(vi.mocked(releasePageFor).mock.calls.map(([, page]) => page)).toEqual([{ pageId: X.page, pageToken: 'first-page' }]);
    expect(await primary()).toEqual([Y.adAccount]);
    expect((await worker((tx) => loadActiveConnectionTx(tx, accountA, 'first')))?.id).toBe(second);
    expect(await q('SELECT user_token_enc, page_token_enc, meta_user_id FROM meta_ad_connections WHERE id=$1', [first])).toEqual([{ user_token_enc: '', page_token_enc: '', meta_user_id: null }]);
  });

  const hook = (pageId: string, lead: string) => ({ object: 'page', entry: [{ id: pageId, changes: [{ field: 'leadgen', value: { page_id: pageId, leadgen_id: lead } }] }] });
  const uses = async (page: string, ending: string | null = null) => (await q('SELECT u FROM crm_page_subscription_uses($1,$2) u', [page, ending])).map((r) => r.u);
  const ownerOf = async (page: string) => (await q('SELECT crm_page_owner_account($1)::text AS id', [page]))[0].id;

  it('a further Page of a login brings its leads to this workspace, each read with its own Page token', async () => {
    expect((await listAvailablePages(asA, second)).map((p) => p.id)).toEqual([P.page]);
    expect((await addPage(asA, P.page, second)).map((p) => [p.pageId, p.connectionId, p.isFirst, p.subscribed]))
      .toEqual([[X.page, first, true, false], [Y.page, second, true, false], [P.page, second, false, true]]);
    expect(vi.mocked(subscribePageFor).mock.calls.map(([account, page, use]) => [account, page, use])).toEqual([[accountA, { pageId: P.page, pageToken: 'second-new-page' }, 'leads']]);
    expect(JSON.stringify(await listLinkedPages(asA))).not.toMatch(/token|-page/);
    expect(await listLinkedPages(asB)).toEqual([]);
    await handlePageWebhookJob(hook(P.page, P.lead));
    await handleLeadgenFetchJob(accountA, { leadgenId: P.lead });
    expect(calls.list).toEqual([['lead', P.lead, 'second-new-page']]);
    expect(await q('SELECT account_id::text AS a, connection_id::text AS c, page_id, status FROM meta_leads WHERE leadgen_id=$1', [P.lead])).toEqual([{ a: accountA, c: second, page_id: P.page, status: 'fetched' }]);
    calls.list.length = 0;
    await handleLeadsSyncJob(accountA, {});
    expect(calls.list.filter(([what]) => what === 'forms')).toEqual([['forms', X.page, 'first-page'], ['forms', Y.page, 'second-page'], ['forms', P.page, 'second-new-page']]);
    expect((await listLeadFormOptions(asA)).find((f) => f.id === `6${P.page}`)).toMatchObject({ pageId: P.page });
    // Code from before asks the old function: it drops the lead instead of reading it with the first Page's token.
    expect(await q('SELECT * FROM crm_resolve_page_account($1)', [P.page])).toEqual([]);
  });

  it('a dead token of a further Page stops that Page only, and a continuation goes on with its Page', async () => {
    await addPage(asA, P.page, second);
    calls.expired = 'second-new-page';
    await handleLeadsSyncJob(accountA, {});
    expect((await rows()).map((r) => r.status)).toEqual(['active', 'active']);
    expect((await listLinkedPages(asA)).map((p) => p.lastErrorCode)).toEqual([null, null, '190']);
    calls.expired = ''; calls.list.length = 0;
    await handleLeadsSyncJob(accountA, { connectionId: second, since: 1, formId: `6${P.page}`, after: null, pageId: P.page });
    expect(used()).toEqual(['second-new-page']);
  });

  it('a Page belongs to one login of one workspace, whichever came first and also at the same moment', async () => {
    expect(await failure(addPage(asA, X.page, second))).toBe('page_in_use');
    expect(await failure(addPage(asA, Z.page, second))).toBe('invalid_choice');
    await addPage(asA, P.page, second);
    expect(await ownerOf(P.page)).toBe(accountA);
    USERS.second.adAccounts.push(Z.adAccount);
    try {
      await startConnection(asB, 'second');
      expect(await failure(finishConnection(asB, { adAccountId: Z.adAccount, pageId: P.page }))).toBe('page_in_use');
      await removePage(asA, P.page);
      const both = await Promise.all([failure(addPage(asA, P.page, second)), failure(finishConnection(asB, { adAccountId: Z.adAccount, pageId: P.page }))]);
      expect(both.sort()).toEqual(['page_in_use', 'resolved']);
      // The other order: the other workspace holds it as its first Page.
      await q('DELETE FROM meta_ad_pages WHERE account_id=$1', [accountA]);
      if ((await listConnections(asB))[0].status === 'pending') await finishConnection(asB, { adAccountId: Z.adAccount, pageId: P.page });
      expect(await failure(addPage(asA, P.page, second))).toBe('page_in_use');
      await handlePageWebhookJob(hook(P.page, P.lead));
      expect(await q('SELECT account_id::text AS a FROM meta_leads WHERE leadgen_id=$1', [P.lead])).toEqual([{ a: accountB }]);
    } finally {
      USERS.second.adAccounts.pop();
      await q('DELETE FROM meta_leads WHERE account_id=$1', [accountB]);
    }
  });

  it('removing a Page or ending a login gives up only its own webhooks', async () => {
    await addPage(asA, P.page, second);
    const [{ id: row }] = await q('SELECT id::text AS id FROM meta_ad_pages WHERE page_id=$1', [P.page]);
    expect([await uses(P.page), await uses(P.page, row), await uses(P.page, second), await uses(Y.page, row)]).toEqual([['leads'], [], [], ['leads']]);
    expect(await removePage(asB, P.page)).toEqual([]);
    expect(releasePageFor).not.toHaveBeenCalled();
    expect(await failure(removePage(asA, Y.page))).toBe('invalid_choice');
    expect((await removePage(asA, P.page)).map((p) => p.pageId)).toEqual([X.page, Y.page]);
    expect(vi.mocked(releasePageFor).mock.calls.map(([, page, , ending]) => [page, ending])).toEqual([[{ pageId: P.page, pageToken: 'second-new-page' }, row]]);
    await handlePageWebhookJob(hook(P.page, P.lead));
    expect(await q('SELECT 1 FROM meta_leads WHERE leadgen_id=$1', [P.lead])).toEqual([]);

    await addPage(asA, P.page, second);
    vi.mocked(releasePageFor).mockClear();
    await disconnect(asA, first);
    expect(releasePageFor).not.toHaveBeenCalled();
    expect((await listLinkedPages(asA)).map((p) => p.pageId)).toEqual([Y.page, P.page]);
    await disconnect(asA, second);
    expect(vi.mocked(releasePageFor).mock.calls.map(([, page]) => page.pageId)).toEqual([P.page]);
    expect(await q('SELECT 1 FROM meta_ad_pages WHERE account_id=$1', [accountA])).toEqual([]);
    expect(await ownerOf(P.page)).toBeNull();
  });

  it('a Page the user lost holds up neither its removal nor the end of the login; what is given up is not asked for twice', async () => {
    const answer = (...errors: (MetaApiError | null)[]) => { for (const error of errors) vi.mocked(releasePageFor).mockImplementationOnce(async () => { if (error) throw error; }); };
    const error = (httpStatus: number, code: number | null) => new MetaApiError('x', { httpStatus, code });
    const asked = () => vi.mocked(releasePageFor).mock.calls.splice(0).map(([, page]) => page.pageId);
    const subscribed = async () => (await listLinkedPages(asA)).filter((p) => p.connectionId === second).map((p) => [p.pageId, p.subscribed]);
    for (const code of [10, 100, 200]) {
      await addPage(asA, P.page, second);
      for (const temporary of [error(503, null), error(500, 200), error(400, 4)]) {
        answer(temporary);
        expect(await failure(removePage(asA, P.page))).toBe('revoke_failed');
      }
      answer(error(403, code));
      expect((await removePage(asA, P.page)).map((p) => p.pageId)).toEqual([X.page, Y.page]);
    }
    await addPage(asA, P.page, second);
    await q('UPDATE meta_ad_connections SET page_subscribed_at=now() WHERE id=$1', [second]);
    asked();
    answer(null, error(503, null));
    expect(await failure(disconnect(asA, second))).toBe('revoke_failed');
    expect(asked()).toEqual([Y.page, P.page]);
    expect(await subscribed()).toEqual([[Y.page, false], [P.page, true]]);
    answer(error(403, 10));
    expect(await disconnect(asA, second)).toMatchObject({ id: second, status: 'disconnected' });
    expect(asked()).toEqual([P.page]);
    expect(await q('SELECT 1 FROM meta_ad_pages WHERE account_id=$1', [accountA])).toEqual([]);
  });

  it('a form of a further Page that Meta refuses for good is stepped over: its code stays and the window moves', async () => {
    await addPage(asA, P.page, second);
    const original = vi.mocked(listFormLeads).getMockImplementation()!;
    const page = async () => (await q('SELECT leads_synced_at, last_error_code FROM meta_ad_pages WHERE page_id=$1', [P.page]))[0];
    const until = Date.now() + 60_000;
    try {
      vi.mocked(listFormLeads).mockRejectedValue(new MetaApiError('Meta API error: 400', { httpStatus: 400, code: 100, subcode: 33 }));
      await handleLeadsSyncJob(accountA, { connectionId: second, since: 1, formId: `6${P.page}`, after: null, pageId: P.page, until });
      expect(await page()).toEqual({ leads_synced_at: new Date(until), last_error_code: '100:33' });
      // The next scheduled run that can read it clears the code.
      vi.mocked(listFormLeads).mockImplementation(async () => ({ leads: [], nextCursor: null }));
      await handleLeadsSyncJob(accountA, {});
      expect((await page()).last_error_code).toBeNull();
    } finally {
      vi.mocked(listFormLeads).mockImplementation(original);
    }
  });

  it('a further Page whose reading went on in a job that code from before ended is read from before again', async () => {
    await addPage(asA, P.page, second);
    const before = '2026-12-01T10:00:00.000Z';
    await q('UPDATE meta_ad_pages SET leads_synced_at=$2 WHERE page_id=$1', [P.page, before]);
    await q('DELETE FROM jobs WHERE tenant_id=$1', [accountA]);
    const original = vi.mocked(listFormLeads).getMockImplementation()!;
    const synced = async () => (await q('SELECT leads_synced_at FROM meta_ad_pages WHERE page_id=$1', [P.page]))[0].leads_synced_at.toISOString();
    const more = async () => (await q("SELECT payload FROM jobs WHERE tenant_id=$1 AND payload ? 'pageId' ORDER BY created_at, id", [accountA])).map((r) => r.payload);
    try {
      vi.mocked(listFormLeads).mockImplementation(async (form) => ({ leads: [], nextCursor: form === `6${P.page}` ? 'more' : null }));
      await handleLeadsSyncJob(accountA, {});
      expect(await synced()).toBe(before);
      // The old worker takes that job, knows no such Page and ends it. The next run starts at the same time again and goes on.
      await q("UPDATE jobs SET status='done' WHERE tenant_id=$1", [accountA]);
      await handleLeadsSyncJob(accountA, {});
      const jobs = await more();
      expect(jobs).toHaveLength(2);
      expect(jobs[1]).toMatchObject({ pageId: P.page, since: jobs[0].since });
      vi.mocked(listFormLeads).mockImplementation(async () => ({ leads: [], nextCursor: null }));
      await handleLeadsSyncJob(accountA, jobs[1]);
      expect(await synced()).toBe(new Date(jobs[1].until).toISOString());
      await handleLeadsSyncJob(accountA, jobs[0]); // late: never back
      expect(await synced()).toBe(new Date(jobs[1].until).toISOString());
    } finally {
      vi.mocked(listFormLeads).mockImplementation(original);
    }
  });

  it('with the first Page of a login lost, an ad runs from the chosen further Page or not at all', async () => {
    await addPage(asA, P.page, second);
    const own = USERS.second.pages;
    const pageOf = async (pageId: string) => (await q('SELECT page_id FROM meta_ad_drafts WHERE id=$1', [(await requestAdCreate(asA, { ...input(Y.adAccount), pageId })).id]))[0].page_id;
    expect([await pageOf(Y.page), await pageOf(P.page)]).toEqual([Y.page, P.page]);
    USERS.second.pages = [P.page];
    try {
      expect(await pageOf(P.page)).toBe(P.page);
      expect(await failure(pageOf(Y.page))).toBe('invalid_choice');
    } finally {
      USERS.second.pages = own;
    }
  });

  it('code from before that ends a login leaves no Page and no token behind', async () => {
    await addPage(asA, P.page, second);
    await worker((tx) => tx.$executeRaw`UPDATE meta_ad_connections SET status='disconnected' WHERE account_id=${accountA}::uuid AND id=${second}::uuid`);
    expect(await q('SELECT 1 FROM meta_ad_pages WHERE page_id=$1', [P.page])).toEqual([]);
  });

  it('signing in again renews the tokens of its further Pages too', async () => {
    await addPage(asA, P.page, second);
    await q("UPDATE meta_ad_pages SET page_token_enc=$2, last_error_code='190' WHERE page_id=$1", [P.page, encrypt('old')]);
    await startConnection(asA, 'second');
    expect((await worker((tx) => loadActiveConnectionTx(tx, accountA, { connectionId: second }, P.page)))?.pageToken).toBe('second-new-page');
    expect((await listLinkedPages(asA)).find((p) => p.pageId === P.page)).toMatchObject({ lastErrorCode: null, subscribed: true });
  });

  it('ads, forms and targeting take the login and Page that was chosen', async () => {
    await addPage(asA, P.page, second);
    expect(await listAdPages(asA, Y.adAccount)).toMatchObject([{ id: Y.page, connected: true, first: true }, { id: P.page, connected: true }, { id: X.page, connected: false }]);
    expect(await listAdPages(asA, X.adAccount)).toEqual([{ id: X.page, name: X.page, connected: true, first: true }]);
    await handleLeadsSyncJob(accountA, {});
    calls.list.length = 0;
    const leadAd = (page: string | null, form: string) => requestAdCreate(asA, { ...input(Y.adAccount), kind: 'lead_form', leadFormId: form, pageId: page });
    expect(await failure(leadAd(P.page, `6${Y.page}`))).toBe('invalid_choice');
    expect(await failure(leadAd(null, `6${P.page}`))).toBe('invalid_choice');
    expect(await failure(leadAd(X.page, `6${X.page}`))).toBe('invalid_choice');
    const draft = await leadAd(P.page, `6${P.page}`);
    expect(await q('SELECT page_id, connection_id::text AS c FROM meta_ad_drafts WHERE id=$1', [draft.id])).toEqual([{ page_id: P.page, c: second }]);
    const form = { name: 'New', questions: ['PHONE'], customQuestions: [] } as never;
    await createPageLeadForm(asA, form, { adAccountId: Y.adAccount, pageId: P.page });
    expect(calls.list.filter(([what]) => what === 'new form')).toEqual([['new form', P.page, 'second-new-page']]);
    expect(await failure(createPageLeadForm(asA, form, { adAccountId: X.adAccount, pageId: P.page }))).toBe('not_connected');
    // Without a choice it is the first login's Page; when that login has expired, nobody else's.
    await createPageLeadForm(asA, form);
    expect(calls.list.at(-1)).toEqual(['new form', X.page, 'first-page']);
    calls.list.length = 0;
    await q("UPDATE meta_ad_connections SET status='token_invalid' WHERE id=$1", [first]);
    expect(await failure(createPageLeadForm(asA, form))).toBe('not_connected');
    expect(calls.list).toEqual([]);
    await searchAdTargeting(asA, 'interest', 'shoes', Y.adAccount);
    expect(used()).toEqual(['second-user']);
  });

  it('adding a Page needs an admin and the switch; removing works without it', async () => {
    expect(await failure(addPage({ ...asA, role: 'agent' }, P.page, second))).toBe('forbidden');
    expect(await failure(addPage(asA, P.page))).toBe('invalid_request');
    await addPage(asA, P.page, second);
    process.env.META_ADS_MULTI_LOGIN_ENABLED = '';
    expect(await failure(addPage(asA, P.page, second))).toBe('invalid_request');
    expect(await failure(removePage({ ...asA, role: 'agent' }, P.page))).toBe('forbidden');
    expect((await removePage(asA, P.page)).map((p) => p.pageId)).toEqual([X.page, Y.page]);
  });

  it('a number without a country code uses the country chosen for its Page, and none without a choice', async () => {
    await addPage(asA, P.page, second);
    const national = `98${seed}`;
    calls.answers = [{ name: 'full_name', values: ['Asha'] }, { name: 'phone_number', values: [national] }];
    const contactOf = async (page: string, lead: string) => {
      await q('DELETE FROM meta_leads WHERE leadgen_id=$1', [lead]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [accountA]);
      await handlePageWebhookJob(hook(page, lead));
      await handleLeadgenFetchJob(accountA, { leadgenId: lead });
      return (await q('SELECT l.status, c.phone FROM meta_leads l LEFT JOIN contacts c ON c.id=l.contact_id WHERE l.leadgen_id=$1', [lead]))[0];
    };
    try {
      expect(await contactOf(P.page, P.lead)).toEqual({ status: 'fetched', phone: null });
      expect((await setPageCountry(asA, P.page, '91')).map((p) => p.countryCode)).toEqual([null, null, '91']);
      expect(await contactOf(P.page, P.lead)).toEqual({ status: 'fetched', phone: `91${national}` });
      expect(await contactOf(Y.page, Y.lead)).toEqual({ status: 'fetched', phone: null });
      await setPageCountry(asA, Y.page, '44');
      expect(await contactOf(Y.page, Y.lead)).toEqual({ status: 'fetched', phone: `44${national}` });
      expect(await contactOf(X.page, X.lead)).toEqual({ status: 'fetched', phone: null });
      calls.answers = [{ name: 'phone_number', values: [`+1 415${seed.slice(1)}`] }];
      expect(await contactOf(P.page, P.lead)).toEqual({ status: 'fetched', phone: `1415${seed.slice(1)}` });
      expect(await failure(setPageCountry(asB, P.page, '91'))).toBe('not_found');
      expect(await failure(setPageCountry({ ...asA, role: 'agent' }, P.page, '91'))).toBe('forbidden');
      expect(await failure(setPageCountry(asA, P.page, '0'))).toBe('invalid_request');
      process.env.META_ADS_MULTI_LOGIN_ENABLED = '';
      expect(await failure(setPageCountry(asA, P.page, '91'))).toBe('invalid_request');
      expect((await setPageCountry(asA, P.page, null)).map((p) => p.countryCode)).toEqual([null, '44', null]);
    } finally {
      calls.answers = [];
    }
  });

  it('settings and ad accounts are for the named login', async () => {
    expect(await failure(updateCapiSettings(asA, { capiAutoLead: true }))).toBe('invalid_request');
    expect(await failure(updateCapiSettings(asB, { capiAutoLead: true }, second))).toBe('not_connected');
    await updateCapiSettings(asA, { capiAutoLead: true }, second);
    expect((await rows()).map((r) => r.capi_auto_lead)).toEqual([false, true]);
    expect(await failure(listAvailableAdAccounts(asA))).toBe('invalid_request');
    expect((await listAvailableAdAccounts(asA, second)).map((a) => a.adAccountId)).toEqual([extra]);
    expect(await failure(addAdAccount(asA, extra, first))).toBe('invalid_choice');
    expect(await failure(addAdAccount(asA, X.adAccount, second))).toBe('invalid_choice');
    expect(await failure(addAdAccount({ ...asA, role: 'agent' }, extra, second))).toBe('forbidden');
    expect((await addAdAccount(asA, extra, second)).find((a) => a.adAccountId === extra)).toMatchObject({ connectionId: second, isPrimary: false });
    // The main ad account of a login stays with it, also when another one is the workspace's primary.
    expect(await failure(removeAdAccount(asA, Y.adAccount))).toBe('invalid_choice');
    await removeAdAccount(asA, extra);
    await disconnect(asA, first);
    expect((await addAdAccount(asA, X.adAccount, second)).map((a) => [a.adAccountId, a.isPrimary])).toEqual([[Y.adAccount, true], [X.adAccount, false]]);
  });
});
