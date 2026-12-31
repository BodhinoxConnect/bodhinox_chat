import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Total budget and hours of a new ad (backlog 65) on PostgreSQL: the switch, the workspace cap, the exact fields for Meta,
// copies, and what code from before total budgets can (not) do with such a draft. Graph is mocked.
const seed = String(Date.now()).slice(-9);
const ID = { adAccount: `71${seed}`, page: `73${seed}` };
const graph = vi.hoisted(() => ({ createCampaign: vi.fn(), createAdSet: vi.fn(), createCreative: vi.fn(), createAd: vi.fn(), find: vi.fn() }));
vi.mock('@/lib/meta/page-subscription', () => ({ subscribePageFor: vi.fn(async () => {}), releasePageFor: vi.fn(async () => {}) }));
vi.mock('./graph', async (original) => ({
  ...(await original<typeof import('./graph')>()),
  exchangeLoginToken: vi.fn(async () => ({ accessToken: 'user-token' })),
  getGrantedScopes: vi.fn(async () => ['ads_read', 'ads_management', 'pages_manage_ads', 'pages_show_list', 'business_management']),
  listAdAccounts: vi.fn(async () => [{ id: ID.adAccount, name: 'Main', currency: 'INR', businessId: null }]),
  listPages: vi.fn(async () => [{ id: ID.page, name: 'Page', accessToken: 'page-token' }]),
  listCampaigns: vi.fn(async () => []),
  listAdObjects: vi.fn(async () => []),
  createCampaign: graph.createCampaign, createAdSet: graph.createAdSet, createCreative: graph.createCreative, createAd: graph.createAd,
  findCreatedByName: graph.find,
}));

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { finishConnection, MetaAdsError, startConnection, type MetaAdsActor } from './connection';
import {
  discardAdDraft, duplicateAdDraft, endStrandedDrafts, getAdDraftSetup, handleAdCreateJob, listAdDrafts, parseAdCreateInput, recheckAdDraft,
  requestAdCreate, requestAdVariant,
} from './create';
import { adSetForm, type AdSetInput } from './graph';
import { getAdManageView, requestAdChange, setBudgetCap } from './manage';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const adminA = randomUUID(), viewerA = randomUUID(), adminB = randomUUID();
const asA: MetaAdsActor = { accountId: accountA, userId: adminA, role: 'admin' };
const viewer: MetaAdsActor = { accountId: accountA, userId: viewerA, role: 'viewer' };
const asB: MetaAdsActor = { accountId: accountB, userId: adminB, role: 'admin' };
const attempt = { attempts: 1, maxAttempts: 5 };
const HASH = 'abcdef0123456789abcdef0123456789';
let owner: pg.Client;
const env: Record<string, string | undefined> = {};
let n = 0;
const nextId = () => `6${seed}${String(++n).padStart(3, '0')}`;

const failure = async (promise: Promise<unknown>) => promise.then(() => 'resolved', (e) => (e instanceof MetaAdsError ? e.code : e));
const HOURS = { days: [1, 5], fromHour: 9, toHour: 18 };
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const input = (over: Record<string, unknown> = {}) => parseAdCreateInput({
  adAccountId: ID.adAccount, kind: 'whatsapp', name: `Ad ${randomUUID().slice(0, 6)}`, lifetimeBudgetMinor: 300000, endTime: inDays(10),
  runTimes: HOURS, countries: ['IN'], primaryText: 'Chat with us', imageHash: HASH, ...over,
})!;
const row = async (id: string) => (await owner.query(
  'SELECT status, step, publish, last_error_code, daily_budget_minor, lifetime_budget_minor, run_times, end_time FROM meta_ad_drafts WHERE id=$1', [id])).rows[0];
const TOTAL = { daily_budget_minor: null, lifetime_budget_minor: '300000', run_times: HOURS };
const audited = async (id: string) => (await owner.query('SELECT action, metadata FROM audit_logs WHERE resource_id=$1 ORDER BY created_at', [id])).rows;
const makeAd = async (over: Record<string, unknown> = {}) => {
  const draft = await requestAdCreate(asA, input(over));
  await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
  return draft;
};
const variantOf = (sourceId: string, replace = false) =>
  ({ sourceId, name: null, primaryText: 'Other words', headline: null, description: null, imageHash: HASH, imageUrl: null, replace });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Total budgets on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const key of ['META_ADS_ENABLED', 'META_ADS_MANAGE_ENABLED', 'META_APP_ID', 'META_APP_SECRET', 'META_ADS_LOGIN_CONFIG_ID', 'AD_TOTAL_BUDGET_ENABLED']) env[key] = process.env[key];
    Object.assign(process.env, {
      META_ADS_ENABLED: 'true', META_ADS_MANAGE_ENABLED: 'true', META_APP_ID: '1234', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '5678',
    });
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Total budget test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, viewerA, adminB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Total A',$2),($3,'Total B',$4)", [accountA, adminA, accountB, adminB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'viewer'),($4,$5,'admin')", [accountA, adminA, viewerA, accountB, adminB]);
    await startConnection(asA, 'login-token');
    await finishConnection(asA, { adAccountId: ID.adAccount, pageId: ID.page });
  });
  beforeEach(async () => {
    vi.resetAllMocks();
    for (const send of [graph.createCampaign, graph.createAdSet, graph.createCreative, graph.createAd]) send.mockImplementation(async () => ({ id: nextId() }));
    graph.find.mockResolvedValue([]);
    process.env.AD_TOTAL_BUDGET_ENABLED = 'true';
    await owner.query('UPDATE meta_ad_connections SET max_daily_budget_minor=NULL WHERE account_id=$1', [accountA]);
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, viewerA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('refuses a total budget while the switch is off, and still finishes one accepted before', async () => {
    const draft = await requestAdCreate(asA, input());
    const made = await makeAd();
    expect(await getAdManageView(asA)).toMatchObject({ totalBudget: true });
    delete process.env.AD_TOTAL_BUDGET_ENABLED;
    expect(await getAdManageView(asA)).not.toHaveProperty('totalBudget');
    expect(await failure(requestAdCreate(asA, input()))).toBe('invalid_request');
    expect(await failure(duplicateAdDraft(asA, made.id))).toBe('invalid_request');
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(await row(draft.id)).toMatchObject({ status: 'created', ...TOTAL });
    // A daily budget works as before.
    const daily = await requestAdCreate(asA, input({ lifetimeBudgetMinor: undefined, dailyBudgetMinor: 50000, runTimes: undefined }));
    expect(await row(daily.id)).toMatchObject({ status: 'queued', daily_budget_minor: '50000', lifetime_budget_minor: null, run_times: null });
  });

  it('stores it apart from a daily budget, shows it, and sends Meta the total, the end and the hours', async () => {
    const draft = await requestAdCreate(asA, input());
    expect(draft).toMatchObject({ status: 'queued', dailyBudget: null, totalBudget: 300000, runTimes: HOURS });
    expect(await row(draft.id)).toMatchObject({ status: 'queued_total', ...TOTAL });
    expect((await listAdDrafts(viewer)).find((d) => d.id === draft.id)).toMatchObject({ dailyBudget: null, totalBudget: 300000, runTimes: HOURS });
    const [entry] = await audited(draft.id);
    expect(entry).toMatchObject({ action: 'meta_ads.ad_create_request', metadata: { lifetimeBudgetMinor: 300000, runTimes: HOURS } });
    expect(entry.metadata).not.toHaveProperty('dailyBudgetMinor');
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(graph.createAdSet).toHaveBeenCalledTimes(1);
    const form = adSetForm(graph.createAdSet.mock.calls[0][2] as AdSetInput);
    expect(form).toMatchObject({ lifetime_budget: '300000', end_time: (await row(draft.id)).end_time.toISOString(), pacing_type: '["day_parting"]' });
    expect(JSON.parse(form.adset_schedule)).toEqual([{ start_minute: 540, end_minute: 1080, days: [1, 5], timezone_type: 'ADVERTISER' }]);
    expect(form).not.toHaveProperty('daily_budget');
    // Nothing is made twice.
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(graph.createCampaign).toHaveBeenCalledTimes(1);
  });

  it('holds a total to the daily cap times the days, on creation and on a copy', async () => {
    const made = await makeAd({ runTimes: null });
    await setBudgetCap(asA, 30000);
    for (const runTimes of [null, { ...HOURS, days: ALL_DAYS }]) {
      expect(await failure(requestAdCreate(asA, input({ runTimes, lifetimeBudgetMinor: 300001 })))).toBe('over_budget_cap');
      expect((await requestAdCreate(asA, input({ runTimes }))).totalBudget).toBe(300000);
      // The same total over fewer days is more a day.
      expect(await failure(requestAdCreate(asA, input({ runTimes, endTime: inDays(5) })))).toBe('over_budget_cap');
    }
    await setBudgetCap(asA, 29000);
    expect(await failure(duplicateAdDraft(asA, made.id))).toBe('over_budget_cap');
    expect(await failure(requestAdCreate(asA, input({ lifetimeBudgetMinor: undefined, runTimes: undefined, dailyBudgetMinor: 29001 })))).toBe('over_budget_cap');
  });

  it('with chosen days, holds it to the cap for each of them, also later in Campaigns', async () => {
    const mondays = { runTimes: { ...HOURS, days: [1] }, endTime: inDays(7) };
    const made = await makeAd({ ...mondays, lifetimeBudgetMinor: 210000 });
    await setBudgetCap(asA, 30000);
    expect(await failure(requestAdCreate(asA, input({ ...mondays, lifetimeBudgetMinor: 210000 })))).toBe('over_budget_cap');
    expect(await failure(requestAdCreate(asA, input({ ...mondays, lifetimeBudgetMinor: 30001 })))).toBe('over_budget_cap');
    expect((await requestAdCreate(asA, input({ ...mondays, lifetimeBudgetMinor: 30000 }))).totalBudget).toBe(30000);
    expect(await failure(requestAdCreate(asA, input()))).toBe('over_budget_cap');
    expect(await failure(duplicateAdDraft(asA, made.id))).toBe('over_budget_cap');

    const adset = (await owner.query('SELECT adset_id FROM meta_ad_drafts WHERE id=$1', [made.id])).rows[0].adset_id;
    await owner.query(`INSERT INTO meta_ad_objects(account_id, connection_id, ad_account_id, level, object_id, campaign_id, name, status, effective_status, lifetime_budget_minor, start_time, end_time)
      SELECT account_id, connection_id, ad_account_id, 'adset', adset_id, campaign_id, name, 'PAUSED', 'PAUSED', lifetime_budget_minor, start_time, end_time FROM meta_ad_drafts WHERE id=$1`, [made.id]);
    const change = (field: 'status' | 'lifetime_budget' | 'end_time', value: string) => failure(requestAdChange(asA, { objectId: adset, field, value }));
    expect(await change('status', 'ACTIVE')).toBe('over_budget_cap');
    expect(await change('lifetime_budget', '30001')).toBe('over_budget_cap');
    expect(await change('end_time', inDays(14))).toBe('over_budget_cap');
    expect(await change('lifetime_budget', '30000')).toBe('resolved');
    expect(await change('end_time', inDays(60))).toBe('resolved');
  });

  it('refuses days of which none falls in the run, new or copied', async () => {
    const day = (from: number) => (new Date().getUTCDay() + from) % 7;
    // Four days ahead is outside a run of a day or two in every time zone.
    const never = { runTimes: { ...HOURS, days: [day(4)] } };
    expect(await failure(requestAdCreate(asA, input({ ...never, endTime: inDays(1.1) })))).toBe('no_scheduled_time');
    expect((await requestAdCreate(asA, input({ ...never, endTime: inDays(7) }))).status).toBe('queued');
    const made = await makeAd(never);
    await owner.query("UPDATE meta_ad_drafts SET end_time=now() + interval '26 hours' WHERE id=$1", [made.id]);
    expect(await failure(duplicateAdDraft(asA, made.id))).toBe('no_scheduled_time');
  });

  describe('sent late, after a re-check', () => {
    /** A draft whose campaign was unclear, re-checked when only `left` of its ten days is left. */
    const late = async (left: string) => {
      const draft = await requestAdCreate(asA, input({ runTimes: null }));
      graph.createCampaign.mockRejectedValueOnce(new Error('timeout'));
      await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
      await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '8 days', end_time=now() + $2::interval WHERE id=$1", [draft.id, left]);
      graph.find.mockResolvedValueOnce([nextId()]);
      expect((await recheckAdDraft(asA, draft.id)).step).toBe('adset');
      return draft.id;
    };
    const kept = async (id: string) => (await owner.query('SELECT status, step, last_error_code, adset_id FROM meta_ad_drafts WHERE id=$1', [id])).rows[0];
    const intent = (id: string, status: string, result: string | null = null) => owner.query(
      'INSERT INTO outbound_intents(account_id, idempotency_key, status, result) VALUES($1, $2, $3, $4::jsonb)', [accountA, `${accountA}:adcreate:${id}:adset`, status, result]);

    it('is not sent into too few days', async () => {
      await setBudgetCap(asA, 30000);
      for (const [left, code] of [['2 days', 'over_budget_cap'], ['20 hours', 'end_date_passed'], ['-1 hour', 'end_date_passed']]) {
        const id = await late(left);
        await handleAdCreateJob(accountA, { draftId: id }, attempt);
        expect(await row(id), left).toMatchObject({ status: 'failed', step: 'adset', last_error_code: code });
      }
      expect(graph.createAdSet).not.toHaveBeenCalled();
      // Without a cap two days are enough.
      await setBudgetCap(asA, null);
      const id = await late('2 days');
      await handleAdCreateJob(accountA, { draftId: id }, attempt);
      expect((await row(id)).status).toBe('created');
    });

    it('is not sent either when its campaign was made late, in the same run', async () => {
      await setBudgetCap(asA, 30000);
      const { id } = await requestAdCreate(asA, input({ runTimes: null }));
      await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '8 days', end_time=now() + interval '2 days' WHERE id=$1", [id]);
      await handleAdCreateJob(accountA, { draftId: id }, attempt);
      expect(graph.createCampaign).toHaveBeenCalledTimes(1);
      expect(graph.createAdSet).not.toHaveBeenCalled();
      expect(await row(id)).toMatchObject({ status: 'failed', step: 'adset', last_error_code: 'over_budget_cap' });
    });

    it('keeps an ad set Meta already has, or may have, but puts no ad in it', async () => {
      await setBudgetCap(asA, 30000);
      const accepted = await late('2 days'), adset = nextId();
      await intent(accepted, 'accepted', JSON.stringify({ id: adset }));
      await handleAdCreateJob(accountA, { draftId: accepted }, attempt);
      expect(await kept(accepted)).toEqual({ status: 'failed', step: 'creative', last_error_code: 'over_budget_cap', adset_id: adset });
      const claimed = await late('20 hours');
      await intent(claimed, 'dispatching');
      const found = nextId();
      graph.find.mockResolvedValueOnce([found]);
      await handleAdCreateJob(accountA, { draftId: claimed }, attempt);
      expect(await kept(claimed)).toEqual({ status: 'failed', step: 'creative', last_error_code: 'end_date_passed', adset_id: found });
      const unclear = await late('20 hours');
      await intent(unclear, 'unknown');
      await handleAdCreateJob(accountA, { draftId: unclear }, attempt);
      expect(await row(unclear)).toMatchObject({ status: 'unknown', step: 'adset' });
      for (const send of [graph.createAdSet, graph.createCreative, graph.createAd]) expect(send).not.toHaveBeenCalled();
    });

    it('makes no ad late after an unclear ad set, creative or ad', async () => {
      await setBudgetCap(asA, 30000);
      for (const [send, following] of [[graph.createAdSet, 'creative'], [graph.createCreative, 'ad'], [graph.createAd, null]] as const) {
        const { id } = await requestAdCreate(asA, input({ runTimes: null }));
        send.mockRejectedValueOnce(new Error('timeout'));
        await handleAdCreateJob(accountA, { draftId: id }, attempt);
        expect((await row(id)).status).toBe('unknown');
        await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '8 days', end_time=now() + interval '2 days' WHERE id=$1", [id]);
        graph.createAd.mockClear();
        graph.find.mockResolvedValueOnce([nextId()]);
        await recheckAdDraft(asA, id);
        await handleAdCreateJob(accountA, { draftId: id }, attempt);
        // An ad Meta already has is recorded as made.
        expect(await row(id)).toMatchObject(following ? { status: 'failed', step: following, last_error_code: 'over_budget_cap' } : { status: 'created' });
        expect(graph.createAd).not.toHaveBeenCalled();
      }
    });

    it('still adds a variant to an ad set that already runs', async () => {
      const made = await makeAd({ runTimes: null });
      await setBudgetCap(asA, 30000);
      await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '8 days', end_time=now() + interval '20 hours' WHERE id=$1", [made.id]);
      const next = await requestAdVariant(asA, variantOf(made.id));
      await handleAdCreateJob(accountA, { draftId: next.id }, attempt);
      expect((await row(next.id)).status).toBe('created');
    });

    it.each([[300000, 'created'], [299999, 'failed']])('counts an ad for exactly one day as one day, with a cap of %i', async (cap, status) => {
      const draft = await requestAdCreate(asA, input({ runTimes: null, endTime: inDays(1.0001) }));
      await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '10 minutes', end_time=now() + interval '23 hours 50 minutes' WHERE id=$1", [draft.id]);
      await setBudgetCap(asA, cap);
      await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
      expect((await row(draft.id)).status).toBe(status);
    });
  });

  it('belongs to admins of its own workspace', async () => {
    const draft = await makeAd();
    expect(await failure(requestAdCreate(viewer, input()))).toBe('forbidden');
    for (const act of [duplicateAdDraft, getAdDraftSetup, discardAdDraft]) expect(await failure(act(viewer, draft.id))).toBe('forbidden');
    expect(await failure(requestAdCreate(asB, input()))).toBe('not_connected');
    for (const act of [recheckAdDraft, getAdDraftSetup, discardAdDraft]) expect(await failure(act(asB, draft.id))).toBe('not_found');
    expect(await listAdDrafts(asB)).toEqual([]);
    // Another workspace's job never reaches it.
    const waiting = await requestAdCreate(asA, input());
    graph.createCampaign.mockClear();
    await handleAdCreateJob(accountB, { draftId: waiting.id }, attempt);
    expect(graph.createCampaign).not.toHaveBeenCalled();
  });

  it('copies the total, the end and the hours; a copy with less than a day left is refused', async () => {
    const made = await makeAd();
    const copy = await duplicateAdDraft(asA, made.id);
    expect(await row(copy.id)).toMatchObject({ status: 'queued_total', step: 'campaign', publish: false, ...TOTAL, end_time: (await row(made.id)).end_time });
    expect((await audited(copy.id))[0].metadata).toEqual({ sourceId: made.id, lifetimeBudgetMinor: 300000 });
    for (const left of ['23 hours', '-2 days']) {
      await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '9 days', end_time=now() + $2::interval WHERE id=$1", [made.id, left]);
      expect(await failure(duplicateAdDraft(asA, made.id))).toBe('end_date_passed');
    }
    // A daily budget keeps its old way: the copy runs without an end.
    const daily = await requestAdCreate(asA, input({ lifetimeBudgetMinor: undefined, dailyBudgetMinor: 50000, runTimes: undefined }));
    await owner.query("UPDATE meta_ad_drafts SET start_time=now() - interval '9 days', end_time=now() - interval '1 day' WHERE id=$1", [daily.id]);
    expect(await row((await duplicateAdDraft(asA, daily.id)).id)).toMatchObject({ status: 'queued', daily_budget_minor: '50000', end_time: null });
  });

  it('an A/B variant and an edit carry it, stay in the ad set and send no budget', async () => {
    const made = await makeAd();
    graph.createAdSet.mockClear();
    for (const replace of [false, true]) {
      const next = await requestAdVariant(asA, variantOf(made.id, replace));
      expect(await row(next.id)).toMatchObject({ status: 'queued_total', step: 'creative', ...TOTAL });
      await handleAdCreateJob(accountA, { draftId: next.id }, attempt);
      expect((await row(next.id)).status).toBe('created');
    }
    expect(graph.createAdSet).not.toHaveBeenCalled();
  });

  it('gives "Start from" the total apart from a daily amount', async () => {
    const made = await makeAd();
    expect(await getAdDraftSetup(asA, made.id)).toMatchObject({ budget: '', totalBudget: '3000.00', runTimes: HOURS });
    const daily = await requestAdCreate(asA, input({ lifetimeBudgetMinor: undefined, dailyBudgetMinor: 50000, runTimes: undefined }));
    expect(await getAdDraftSetup(asA, daily.id)).toMatchObject({ budget: '500.00', totalBudget: null, runTimes: null });
  });

  it('goes on after a re-check, once per step', async () => {
    const draft = await requestAdCreate(asA, input());
    graph.createCampaign.mockRejectedValueOnce(new Error('timeout'));
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(await row(draft.id)).toMatchObject({ status: 'unknown', step: 'campaign' });
    graph.find.mockResolvedValueOnce([nextId()]);
    expect(await recheckAdDraft(asA, draft.id)).toMatchObject({ status: 'queued', step: 'adset', totalBudget: 300000 });
    await handleAdCreateJob(accountA, { draftId: draft.id }, attempt);
    expect(await row(draft.id)).toMatchObject({ status: 'created', ...TOTAL });
    expect(graph.createCampaign).toHaveBeenCalledTimes(1);
    expect(adSetForm(graph.createAdSet.mock.calls[0][2] as AdSetInput)).toMatchObject({ lifetime_budget: '300000' });
  });

  describe('code from before total budgets (a rollback)', () => {
    const refused = { code: '23514', constraint: 'meta_ad_drafts_budget_check' };

    it('never sees it as queued with a daily amount, and cannot re-queue or copy it', async () => {
      const draft = await requestAdCreate(asA, input());
      // Its worker works only on status 'queued'.
      expect(await row(draft.id)).toMatchObject({ status: 'queued_total', daily_budget_minor: null });
      // Its re-check.
      await expect(owner.query("UPDATE meta_ad_drafts SET status='queued' WHERE id=$1", [draft.id])).rejects.toMatchObject(refused);
      // Its copy and its variant: the columns it knows.
      for (const status of ['queued', 'queued_total']) {
        await expect(owner.query(`INSERT INTO meta_ad_drafts(account_id, connection_id, ad_account_id, page_id, kind, name, daily_budget_minor, currency,
            start_time, end_time, countries, age_min, age_max, primary_text, cta_type, image_hash, requested_by, status)
          SELECT account_id, connection_id, ad_account_id, page_id, kind, name || ' (copy)', daily_budget_minor, currency,
            start_time, end_time, countries, age_min, age_max, primary_text, cta_type, image_hash, requested_by, $2
          FROM meta_ad_drafts WHERE id=$1`, [draft.id, status])).rejects.toMatchObject(refused);
      }
      // Neither budget beside the other, no total without an end.
      for (const set of ['daily_budget_minor=1', 'lifetime_budget_minor=NULL', 'end_time=NULL', 'lifetime_budget_minor=0']) {
        await expect(owner.query(`UPDATE meta_ad_drafts SET ${set} WHERE id=$1`, [draft.id]), set).rejects.toMatchObject(refused);
      }
    });

    it('ends a draft whose job it took, without sending anything new', async () => {
      const draft = await requestAdCreate(asA, input());
      const jobs = async () => (await owner.query("SELECT id, attempts, max_attempts, dedupe_key FROM jobs WHERE type='meta.ad_create' AND payload->>'draftId'=$1 ORDER BY created_at", [draft.id])).rows;
      await owner.query("UPDATE meta_ad_drafts SET updated_at=now() - interval '2 hours' WHERE id=$1", [draft.id]);
      // Its own job still waits: left alone.
      await endStrandedDrafts(accountA);
      expect(await jobs()).toHaveLength(1);
      await owner.query("UPDATE jobs SET status='done' WHERE payload->>'draftId'=$1", [draft.id]);
      await endStrandedDrafts(accountB);
      expect(await jobs()).toHaveLength(1);
      await endStrandedDrafts(accountA);
      await endStrandedDrafts(accountA);
      const [, last] = await jobs();
      expect(await jobs()).toHaveLength(2);
      expect(last).toMatchObject({ attempts: 4, max_attempts: 5 });
      // Claiming it counts one more attempt: the last.
      await handleAdCreateJob(accountA, { draftId: draft.id }, { attempts: 5, maxAttempts: 5 });
      expect(await row(draft.id)).toMatchObject({ status: 'failed', last_error_code: 'attempts_exhausted' });
      expect(graph.createCampaign).not.toHaveBeenCalled();
    });

    it('records what Meta already took on that last attempt, and never sends a step again', async () => {
      const withIntent = async (status: string, result: string | null) => {
        const draft = await requestAdCreate(asA, input());
        await owner.query('INSERT INTO outbound_intents(account_id, idempotency_key, status, result) VALUES($1, $2, $3, $4::jsonb)',
          [accountA, `${accountA}:adcreate:${draft.id}:campaign`, status, result]);
        await owner.query("UPDATE meta_ad_drafts SET updated_at=now() - interval '2 hours' WHERE id=$1", [draft.id]);
        await owner.query("UPDATE jobs SET status='done' WHERE payload->>'draftId'=$1", [draft.id]);
        return draft.id;
      };
      /** The clean-up, and the one attempt it queues. */
      const cleanUp = async (id: string) => {
        await endStrandedDrafts(accountA);
        const { rows } = await owner.query("SELECT payload, attempts, max_attempts FROM jobs WHERE type='meta.ad_create' AND status='pending' AND payload->>'draftId'=$1", [id]);
        expect(rows).toHaveLength(1);
        await handleAdCreateJob(accountA, rows[0].payload, { attempts: rows[0].attempts + 1, maxAttempts: rows[0].max_attempts });
      };
      const step = async (id: string) => (await owner.query('SELECT status, step, campaign_id, last_error_code FROM meta_ad_drafts WHERE id=$1', [id])).rows[0];
      // Accepted: its id is kept; the ad set is not started.
      const campaign = nextId();
      const accepted = await withIntent('accepted', JSON.stringify({ id: campaign }));
      await cleanUp(accepted);
      expect(await step(accepted)).toEqual({ status: 'failed', step: 'adset', campaign_id: campaign, last_error_code: 'attempts_exhausted' });
      // Claimed: looked up. Found, it is kept; not found, an admin has to check.
      const found = nextId();
      const claimed = await withIntent('dispatching', null);
      graph.find.mockResolvedValueOnce([found]);
      await cleanUp(claimed);
      expect(await step(claimed)).toEqual({ status: 'failed', step: 'adset', campaign_id: found, last_error_code: 'attempts_exhausted' });
      const unclear = await withIntent('dispatching', null);
      await cleanUp(unclear);
      expect(await step(unclear)).toEqual({ status: 'unknown', step: 'campaign', campaign_id: null, last_error_code: null });
      for (const send of [graph.createCampaign, graph.createAdSet]) expect(send).not.toHaveBeenCalled();
    });
  });
});
