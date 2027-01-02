import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Website ads aimed at sales (backlog 56) on PostgreSQL: the switch, the pixel check on request and right before sending,
// copies, an unclear answer, other workspaces, and what code from before can (not) do with such a draft. Graph is mocked.
const seed = String(Date.now()).slice(-9);
const ID = { adAccount: `81${seed}`, page: `83${seed}`, otherAdAccount: `82${seed}`, otherPage: `84${seed}`, pixel: `85${seed}`, foreign: `86${seed}` };
const graph = vi.hoisted(() => ({ createCampaign: vi.fn(), createAdSet: vi.fn(), createCreative: vi.fn(), createAd: vi.fn(), find: vi.fn(), pixels: vi.fn(), accounts: vi.fn(), pages: vi.fn() }));
vi.mock('@/lib/meta/page-subscription', () => ({ subscribePageFor: vi.fn(async () => {}), releasePageFor: vi.fn(async () => {}) }));
vi.mock('./graph', async (original) => ({
  ...(await original<typeof import('./graph')>()),
  exchangeLoginToken: async () => ({ accessToken: 'user-token' }),
  getGrantedScopes: async () => ['ads_read', 'ads_management', 'pages_manage_ads', 'pages_show_list', 'business_management'],
  listAdAccounts: graph.accounts, listPages: graph.pages, listCampaigns: async () => [], listAdObjects: async () => [],
  createCampaign: graph.createCampaign, createAdSet: graph.createAdSet, createCreative: graph.createCreative, createAd: graph.createAd,
  findCreatedByName: graph.find, listAdPixels: graph.pixels,
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { finishConnection, MetaAdsError, startConnection, type MetaAdsActor } from './connection';
import {
  duplicateAdDraft, endStrandedDrafts, getAdDraftSetup, handleAdCreateJob, listAdDrafts, listPixelsForAd, parseAdCreateInput, recheckAdDraft,
  requestAdCreate, requestAdVariant,
} from './create';
import { adSetForm, type AdSetInput } from './graph';
import { getAdManageView } from './manage';
import { createAdRule, deleteAdRule, handleAdRulesJob, listAdRules } from './rules';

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
const nextId = () => `7${seed}${String(++n).padStart(3, '0')}`;

const failure = async (promise: Promise<unknown>) => promise.then(() => 'resolved', (e) => (e instanceof MetaAdsError ? e.code : e));
const SALES = { pixelId: ID.pixel, event: 'PURCHASE' };
const input = (over: Record<string, unknown> = {}) => parseAdCreateInput({
  adAccountId: ID.adAccount, kind: 'website', name: `Ad ${randomUUID().slice(0, 6)}`, dailyBudgetMinor: 50000, linkUrl: 'https://example.com/shop',
  countries: ['IN'], primaryText: 'Shop now', imageHash: HASH, sales: SALES, ...over,
})!;
const row = async (id: string) => (await owner.query(
  'SELECT kind, status, step, publish, last_error_code, sales_pixel_id, sales_event, campaign_id, adset_id FROM meta_ad_drafts WHERE id=$1', [id])).rows[0];
const STORED = { kind: 'website_sales', sales_pixel_id: ID.pixel, sales_event: 'PURCHASE' };
const run = (id: string, at = attempt) => handleAdCreateJob(accountA, { draftId: id }, at);
const makeAd = async (over: Record<string, unknown> = {}) => {
  const draft = await requestAdCreate(asA, input(over));
  await run(draft.id);
  return draft;
};
const variantOf = (sourceId: string, replace = false) =>
  ({ sourceId, name: null, primaryText: 'Other words', headline: null, description: null, imageHash: HASH, imageUrl: null, replace });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Ads aimed at sales on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const key of ['META_ADS_ENABLED', 'META_ADS_MANAGE_ENABLED', 'META_APP_ID', 'META_APP_SECRET', 'META_ADS_LOGIN_CONFIG_ID', 'AD_SALES_GOAL_ENABLED', 'AD_TOTAL_BUDGET_ENABLED']) env[key] = process.env[key];
    Object.assign(process.env, {
      META_ADS_ENABLED: 'true', META_ADS_MANAGE_ENABLED: 'true', META_APP_ID: '1234', META_APP_SECRET: 'test-only-secret', META_ADS_LOGIN_CONFIG_ID: '5678', AD_TOTAL_BUDGET_ENABLED: 'true',
    });
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Sales goal test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, viewerA, adminB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Sales A',$2),($3,'Sales B',$4)", [accountA, adminA, accountB, adminB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'viewer'),($4,$5,'admin')", [accountA, adminA, viewerA, accountB, adminB]);
    for (const [actor, adAccount, page] of [[asA, ID.adAccount, ID.page], [asB, ID.otherAdAccount, ID.otherPage]] as const) {
      graph.accounts.mockResolvedValue([{ id: adAccount, name: 'Main', currency: 'INR', businessId: null }]);
      graph.pages.mockResolvedValue([{ id: page, name: 'Page', accessToken: 'page-token' }]);
      await startConnection(actor, 'login-token');
      await finishConnection(actor, { adAccountId: adAccount, pageId: page });
    }
  });
  beforeEach(() => {
    vi.resetAllMocks();
    for (const send of [graph.createCampaign, graph.createAdSet, graph.createCreative, graph.createAd]) send.mockImplementation(async () => ({ id: nextId() }));
    graph.find.mockResolvedValue([]);
    graph.pixels.mockImplementation(async (adAccount: string) => [{ id: adAccount === ID.adAccount ? ID.pixel : ID.foreign, name: 'Shop', lastFiredAt: null }]);
    process.env.AD_SALES_GOAL_ENABLED = 'true';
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

  it('makes the campaign and ad set for the pixel and event, paused as chosen', async () => {
    const draft = await requestAdCreate(asA, input());
    expect(draft).toMatchObject({ kind: 'website', status: 'queued', dailyBudget: 50000, sales: SALES });
    expect(await row(draft.id)).toMatchObject({ ...STORED, status: 'queued_sales', publish: false });
    await run(draft.id);
    expect(await row(draft.id)).toMatchObject({ ...STORED, status: 'created', step: 'done' });
    expect(graph.createCampaign.mock.calls[0][2]).toMatchObject({ kind: 'website', status: 'PAUSED', sales: SALES });
    const form = adSetForm(graph.createAdSet.mock.calls[0][2] as AdSetInput);
    expect(form).toMatchObject({ optimization_goal: 'OFFSITE_CONVERSIONS', daily_budget: '50000', status: 'PAUSED' });
    expect(JSON.parse(form.promoted_object)).toEqual({ pixel_id: ID.pixel, custom_event_type: 'PURCHASE' });
    // A total budget goes with it.
    const total = await requestAdCreate(asA, input({ dailyBudgetMinor: undefined, lifetimeBudgetMinor: 300000, endTime: new Date(Date.now() + 10 * 86_400_000).toISOString() }));
    expect(await row(total.id)).toMatchObject({ ...STORED, status: 'queued_sales' });
    await run(total.id);
    expect(adSetForm(graph.createAdSet.mock.calls[1][2] as AdSetInput)).toMatchObject({ lifetime_budget: '300000', optimization_goal: 'OFFSITE_CONVERSIONS' });
  });

  it('is refused while the switch is off, and a visits ad is then made exactly as before; an accepted one is finished', async () => {
    const accepted = await requestAdCreate(asA, input());
    const made = await makeAd();
    delete process.env.AD_SALES_GOAL_ENABLED;
    graph.pixels.mockClear();
    expect(await failure(requestAdCreate(asA, input()))).toBe('invalid_request');
    expect(await failure(duplicateAdDraft(asA, made.id))).toBe('invalid_request');
    expect(await getAdManageView(asA)).not.toHaveProperty('salesGoal');
    // An edit and an A/B variant of an ad that exists keep working, for sales.
    for (const replace of [false, true]) {
      const next = await requestAdVariant(asA, variantOf(made.id, replace));
      await run(next.id);
      expect(await row(next.id)).toMatchObject({ ...STORED, status: 'created' });
    }
    const visits = await makeAd({ sales: undefined });
    expect(visits).not.toHaveProperty('sales');
    expect(await getAdDraftSetup(asA, visits.id)).not.toHaveProperty('sales');
    expect(await row(visits.id)).toMatchObject({ kind: 'website', status: 'created', sales_pixel_id: null, sales_event: null });
    expect(adSetForm(graph.createAdSet.mock.calls.at(-1)![2] as AdSetInput)).toMatchObject({ optimization_goal: 'LINK_CLICKS' });
    expect(graph.pixels).not.toHaveBeenCalled();
    await run(accepted.id);
    expect(await row(accepted.id)).toMatchObject({ ...STORED, status: 'created' });
    process.env.AD_SALES_GOAL_ENABLED = 'true';
    expect(await getAdManageView(asA)).toMatchObject({ salesGoal: true });
  });

  it('takes only a pixel of that ad account, from an admin of its workspace', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM meta_ad_drafts')).rows[0].n;
    expect(await failure(requestAdCreate(asA, input({ sales: { ...SALES, pixelId: ID.foreign } })))).toBe('pixel_not_available');
    expect(await failure(requestAdCreate(viewer, input()))).toBe('forbidden');
    expect(await failure(listPixelsForAd(viewer, ID.adAccount))).toBe('forbidden');
    // Workspace B: neither the ad account nor the pixel of A, and no copy of its ad.
    expect(await failure(listPixelsForAd(asB, ID.adAccount))).toBe('invalid_choice');
    expect(await failure(requestAdCreate(asB, input()))).toBe('invalid_choice');
    expect(await failure(requestAdCreate(asB, input({ adAccountId: ID.otherAdAccount })))).toBe('pixel_not_available');
    expect((await owner.query('SELECT count(*)::int AS n FROM meta_ad_drafts')).rows[0].n).toBe(before);
    const made = await makeAd();
    expect(await failure(duplicateAdDraft(asB, made.id))).toBe('not_found');
    expect(await failure(getAdDraftSetup(asB, made.id))).toBe('not_found');
    expect(await listAdDrafts(asB)).toEqual([]);
    expect(await listPixelsForAd(asB, ID.otherAdAccount)).toMatchObject([{ id: ID.foreign }]);
  });

  it('sends nothing when the pixel left the ad account before the campaign or before the ad set', async () => {
    const first = await requestAdCreate(asA, input());
    graph.pixels.mockResolvedValueOnce([]);
    await run(first.id);
    expect(await row(first.id)).toMatchObject({ status: 'failed', step: 'campaign', last_error_code: 'pixel_not_available' });
    expect(graph.createCampaign).not.toHaveBeenCalled();
    const second = await requestAdCreate(asA, input());
    graph.pixels.mockResolvedValueOnce([{ id: ID.pixel, name: null, lastFiredAt: null }]).mockResolvedValueOnce([]);
    await run(second.id);
    expect(await row(second.id)).toMatchObject({ status: 'failed', step: 'adset', last_error_code: 'pixel_not_available' });
    expect(graph.createAdSet).not.toHaveBeenCalled();
  });

  it('waits when the pixels cannot be read, and stops when Meta refuses to show them', async () => {
    const draft = await requestAdCreate(asA, input());
    graph.pixels.mockRejectedValueOnce(new Error('network'));
    await expect(run(draft.id)).rejects.toThrow('network');
    expect(await row(draft.id)).toMatchObject({ status: 'queued_sales', step: 'campaign' });
    graph.pixels.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 403, code: 200 }));
    await run(draft.id);
    expect(await row(draft.id)).toMatchObject({ status: 'failed', step: 'campaign' });
    expect(graph.createCampaign).not.toHaveBeenCalled();
  });

  it('never sends a step again after an unclear answer, and goes on for sales after a re-check', async () => {
    const draft = await requestAdCreate(asA, input());
    graph.createAdSet.mockRejectedValueOnce(new Error('timeout'));
    await run(draft.id);
    expect(await row(draft.id)).toMatchObject({ ...STORED, status: 'unknown', step: 'adset' });
    await run(draft.id);
    expect(graph.createAdSet).toHaveBeenCalledTimes(1);
    graph.find.mockResolvedValueOnce([nextId()]);
    expect(await recheckAdDraft(asA, draft.id)).toMatchObject({ status: 'queued', step: 'creative', sales: SALES });
    expect(await row(draft.id)).toMatchObject({ status: 'queued_sales' });
    await run(draft.id);
    expect(await row(draft.id)).toMatchObject({ ...STORED, status: 'created' });
    expect(graph.createCampaign).toHaveBeenCalledTimes(1);
    expect(graph.createAdSet).toHaveBeenCalledTimes(1);
  });

  it.each(['campaign', 'creative', 'ad'] as const)('an unclear answer at the %s: found, it goes on; not found, it waits; never sent twice', async (step) => {
    const send = { campaign: graph.createCampaign, creative: graph.createCreative, ad: graph.createAd }[step];
    for (const found of [true, false]) {
      vi.clearAllMocks();
      const draft = await requestAdCreate(asA, input());
      send.mockRejectedValueOnce(new Error('timeout'));
      if (found) graph.find.mockResolvedValueOnce([nextId()]);
      await run(draft.id);
      expect(await row(draft.id)).toMatchObject(found ? { ...STORED, status: 'created' } : { ...STORED, status: 'unknown', step });
      await run(draft.id);
      if (!found) {
        expect(await recheckAdDraft(asA, draft.id)).toMatchObject({ status: 'unknown', step });
        graph.find.mockResolvedValueOnce([nextId()]);
        await recheckAdDraft(asA, draft.id);
        await run(draft.id);
      }
      expect(await row(draft.id)).toMatchObject({ ...STORED, status: 'created', step: 'done' });
      for (const create of [graph.createCampaign, graph.createAdSet, graph.createCreative, graph.createAd]) expect(create).toHaveBeenCalledTimes(1);
    }
  });

  it('two workers at once make one campaign, ad set, creative and ad', async () => {
    const draft = await requestAdCreate(asA, input());
    let claimed = () => {}, answer = () => {};
    const sending = new Promise<void>((resolve) => { claimed = resolve; });
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    const id = nextId();
    graph.createCampaign.mockImplementationOnce(async () => { claimed(); await gate; return { id }; });
    const first = run(draft.id);
    await sending;
    await run(draft.id);
    answer();
    await first;
    // The second could not tell whether the first one's send arrived, so the ad waits for a check instead of a second send.
    expect(await row(draft.id)).toMatchObject({ status: 'unknown', step: 'adset', campaign_id: id });
    await run(draft.id);
    expect(graph.createCampaign).toHaveBeenCalledTimes(1);
    expect(graph.createAdSet).not.toHaveBeenCalled();
    // Side by side from the start: whatever the order, nothing is sent twice.
    const other = await requestAdCreate(asA, input());
    vi.clearAllMocks();
    await Promise.all([run(other.id), run(other.id)]);
    for (const create of [graph.createCampaign, graph.createAdSet, graph.createCreative, graph.createAd]) expect(create.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('after an unclear answer never takes the campaign of another ad, and still finds its own, for every kind', async () => {
    const whatsapp = { kind: 'whatsapp', linkUrl: undefined, sales: undefined }, visits = { sales: undefined };
    for (const over of [{}, visits, whatsapp, { ...whatsapp, kind: 'instagram_direct' }]) {
      const name = `Same ${randomUUID().slice(0, 6)}`;
      const unclear = await requestAdCreate(asA, input({ ...over, name }));
      const first = await requestAdCreate(asA, input({ ...over, name }));
      graph.createAdSet.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 400, code: 100 }));
      await run(first.id);
      const other = (await row(first.id)).campaign_id, own = nextId();
      graph.createCampaign.mockClear();
      graph.createCampaign.mockRejectedValueOnce(new Error('timeout'));
      graph.find.mockResolvedValueOnce([other]);
      await run(unclear.id);
      expect(await row(unclear.id)).toMatchObject({ status: 'unknown', step: 'campaign', campaign_id: null });
      graph.find.mockResolvedValueOnce([other]);
      expect(await recheckAdDraft(asA, unclear.id)).toMatchObject({ status: 'unknown', campaignId: null });
      graph.find.mockResolvedValueOnce([other, own]);
      expect(await recheckAdDraft(asA, unclear.id)).toMatchObject({ status: 'queued', step: 'adset', campaignId: own });
      expect(graph.createCampaign).toHaveBeenCalledTimes(1);
      const kind = 'kind' in over ? over.kind : 'website';
      expect(graph.find.mock.calls.at(-1)![5]).toEqual({ kind, sales: 'sales' in over ? null : SALES });
    }
  });

  it('keeps the aim, pixel and event in a copy, an A/B variant, an edit and "Start from"', async () => {
    const made = await makeAd({ sales: { ...SALES, event: 'ADD_TO_CART' } });
    const source = await row(made.id);
    const kept = { kind: 'website_sales', sales_pixel_id: ID.pixel, sales_event: 'ADD_TO_CART', status: 'queued_sales' };
    const copy = await duplicateAdDraft(asA, made.id);
    expect(copy).toMatchObject({ kind: 'website', publish: false, sales: { ...SALES, event: 'ADD_TO_CART' } });
    expect(await row(copy.id)).toMatchObject({ ...kept, step: 'campaign' });
    for (const replace of [false, true]) {
      const next = await requestAdVariant(asA, variantOf(made.id, replace));
      expect(await row(next.id)).toMatchObject({ ...kept, step: 'creative', adset_id: source.adset_id });
    }
    expect(await getAdDraftSetup(asA, made.id)).toMatchObject({ kind: 'website', sales: { pixelId: ID.pixel, event: 'ADD_TO_CART' } });
    expect((await listAdDrafts(asA)).find((d) => d.id === made.id)).toMatchObject({ kind: 'website', sales: { event: 'ADD_TO_CART' } });
  });

  it('a cost per result rule only alerts about an ad for another event than a purchase, at every level', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const names = new Map<string, string>();
    // 'Shop' was made in Ads Manager: no draft says what it counts, so it stays as before.
    for (const name of ['ADD_TO_CART', 'INITIATED_CHECKOUT', 'PURCHASE', 'Shop']) {
      const made = name === 'Shop' ? null : await makeAd({ sales: { ...SALES, event: name } });
      // A variant shares the ad set: still one ad set, one answer.
      if (name === 'ADD_TO_CART') await requestAdVariant(asA, variantOf(made!.id));
      const draft = made ? await row(made.id) : { campaign_id: nextId(), adset_id: nextId() };
      for (const [level, id] of [['campaign', draft.campaign_id], ['adset', draft.adset_id], ['ad', nextId()]]) {
        names.set(id, name);
        await owner.query(`INSERT INTO meta_ad_objects(account_id, connection_id, ad_account_id, level, object_id, campaign_id, adset_id, name, status, effective_status, optimization_goal)
          SELECT $1, id, $2, $3, $4, $5, $6, $7, 'ACTIVE', 'ACTIVE', $8 FROM meta_ad_connections WHERE account_id=$1 AND status='active'`,
        [accountA, ID.adAccount, level, id, draft.campaign_id, level === 'campaign' ? null : draft.adset_id, name, level === 'adset' ? 'OFFSITE_CONVERSIONS' : null]);
        await owner.query(`INSERT INTO meta_ad_insights(account_id, connection_id, ad_account_id, level, object_id, campaign_id, name, objective, day, spend, currency, impressions, clicks, link_clicks)
          SELECT $1, id, $2, $3, $4, $5, $6, 'OUTCOME_SALES', $7::date, 600, 'INR', 10000, 200, 90 FROM meta_ad_connections WHERE account_id=$1 AND status='active'`,
        [accountA, ID.adAccount, level, id, draft.campaign_id, name, day]);
      }
    }
    for (const level of ['campaign', 'adset', 'ad'] as const) {
      const rule = await createAdRule(asA, { name: `Cost ${level}`, level, metric: 'cost_per_result', operator: 'gt', threshold: 100, windowDays: 1, minSpend: 500, action: 'pause' });
      await handleAdRulesJob(accountA);
      const acted = (await listAdRules(asA)).actions.filter((a) => a.ruleId === rule.id);
      expect(acted.map((a) => [names.get(a.objectId), a.outcome]).sort(), level).toEqual([
        ['ADD_TO_CART', 'notified'], ['INITIATED_CHECKOUT', 'notified'], ['PURCHASE', 'queued'], ['Shop', 'queued']]);
      await deleteAdRule(asA, rule.id);
    }
    const paused = (await owner.query("SELECT object_id FROM meta_ad_changes WHERE account_id=$1 AND to_value='PAUSED'", [accountA])).rows.map((r) => names.get(r.object_id));
    expect([...new Set(paused)].sort()).toEqual(['PURCHASE', 'Shop']);
  });

  describe('code from before (an older worker or a rollback)', () => {
    it('cannot work on, re-queue or copy it as an ad for visits', async () => {
      const draft = await requestAdCreate(asA, input());
      // Its worker works only on 'queued' and 'queued_total', its re-check, copy and variant write only those.
      expect((await row(draft.id)).status).toBe('queued_sales');
      for (const status of ['queued', 'queued_total']) {
        await expect(owner.query('UPDATE meta_ad_drafts SET status=$2 WHERE id=$1', [draft.id, status])).rejects.toMatchObject({ code: '23514' });
        await expect(owner.query(`INSERT INTO meta_ad_drafts(account_id, connection_id, ad_account_id, page_id, kind, name, daily_budget_minor, currency,
            start_time, end_time, countries, age_min, age_max, primary_text, link_url, cta_type, image_hash, requested_by, status)
          SELECT account_id, connection_id, ad_account_id, page_id, kind, name || ' (copy)', daily_budget_minor, currency,
            start_time, end_time, countries, age_min, age_max, primary_text, link_url, cta_type, image_hash, requested_by, $2
          FROM meta_ad_drafts WHERE id=$1`, [draft.id, status])).rejects.toMatchObject({ code: '23514' });
      }
      const refused = { code: '23514', constraint: 'meta_ad_drafts_sales_check' };
      for (const set of ["kind='website'", 'sales_pixel_id=NULL', 'sales_event=NULL', "sales_pixel_id='x'", 'sales_pixel_id=NULL, sales_event=NULL', "status='queued'"]) {
        await expect(owner.query(`UPDATE meta_ad_drafts SET ${set} WHERE id=$1`, [draft.id]), set).rejects.toMatchObject(refused);
      }
    });

    it('leaves one behind that is ended later without sending anything', async () => {
      const draft = await requestAdCreate(asA, input());
      await owner.query("UPDATE jobs SET status='done' WHERE payload->>'draftId'=$1", [draft.id]);
      await owner.query("UPDATE meta_ad_drafts SET updated_at=now() - interval '2 hours' WHERE id=$1", [draft.id]);
      await endStrandedDrafts(accountB);
      await endStrandedDrafts(accountA);
      const { rows } = await owner.query("SELECT attempts, max_attempts FROM jobs WHERE type='meta.ad_create' AND status='pending' AND payload->>'draftId'=$1", [draft.id]);
      expect(rows).toEqual([{ attempts: 4, max_attempts: 5 }]);
      await run(draft.id, { attempts: 5, maxAttempts: 5 });
      expect(await row(draft.id)).toMatchObject({ ...STORED, status: 'failed', last_error_code: 'attempts_exhausted' });
      expect(graph.createCampaign).not.toHaveBeenCalled();
    });
  });
});
