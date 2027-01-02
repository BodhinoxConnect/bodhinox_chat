// Money is refused wherever our minor units are not Meta's: before anything is stored or queued, and again in the
// worker for what was stored earlier. The database is a stand-in that answers by table, so each path runs for real.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  currency: null as string | null,
  draft: {} as Record<string, unknown>,
  change: {} as Record<string, unknown>,
  intent: null as string | null,
  writes: [] as string[],
  settled: [] as unknown[][],
  graph: { createCampaign: vi.fn(), createAdSet: vi.fn(), createCreative: vi.fn(), createAd: vi.fn(), updateAdObject: vi.fn(), findCreatedByName: vi.fn(), getAdObject: vi.fn() },
}));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => {
  const sqlOf = (strings: TemplateStringsArray, values: unknown[]) =>
    strings.reduce((sql, part, i) => sql + part + (i < values.length ? (values[i] as { sql?: string } | null)?.sql ?? '?' : ''), '');
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings, values);
      if (/^\s*INSERT/.test(sql)) h.writes.push(sql);
      if (/FROM outbound_intents/.test(sql)) return h.intent ? [{ status: h.intent }] : [];
      if (/FROM meta_ad_connections/.test(sql)) return [{ id: 'c', status: 'active', page_id: '9', scopes: ['ads_read', 'ads_management', 'pages_manage_ads'], max_daily_budget_minor: null, holds: true }];
      if (/INTO meta_ad_changes|FROM meta_ad_changes/.test(sql)) return [h.change];
      if (/FROM meta_ad_objects/.test(sql)) return [{ level: 'campaign', object_id: '73', ad_account_id: '555', campaign_id: '73', adset_id: null, name: 'Diwali',
        status: 'ACTIVE', daily_budget_minor: BigInt(50000), lifetime_budget_minor: BigInt(90000), start_time: null, end_time: null }];
      if (/INTO meta_ad_drafts|FROM meta_ad_drafts/.test(sql)) return [h.draft];
      if (/FROM meta_ad_accounts/.test(sql)) return [{ currency: h.currency }];
      throw new Error(`Unexpected query: ${sql}`);
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings, values);
      h.writes.push(sql);
      if (/UPDATE meta_ad_(drafts|changes) SET status=/.test(sql)) h.settled.push(values.slice(0, 2));
      return 1;
    },
  };
  return { withTenant: (_ctx: unknown, work: (t: typeof tx) => unknown) => work(tx) };
});
vi.mock('./config', async (original) => ({ ...(await original<typeof import('./config')>()), metaAdsConfig: () => ({}), metaAdsManageEnabled: () => true, missingScopes: () => [] }));
vi.mock('./connection', async (original) => ({
  ...(await original<typeof import('./connection')>()),
  loadActiveConnectionTx: async () => ({ id: 'c', userToken: 'token', scopes: ['ads_read', 'ads_management', 'pages_manage_ads'] }),
}));
vi.mock('./graph', async (original) => ({ ...(await original<typeof import('./graph')>()), ...h.graph }));
vi.mock('@/lib/jobs/dispatch', async (original) => ({
  ...(await original<typeof import('@/lib/jobs/dispatch')>()),
  dispatchOnce: (_account: string, _key: string, send: () => unknown) => send(),
}));

import { MetaAdsError, type MetaAdsActor } from './connection';
import { duplicateAdDraft, handleAdCreateJob, parseAdCreateInput, requestAdCreate, requestAdVariant } from './create';
import { META_CURRENCY_OFFSETS, moneyMatchesMeta } from './currency';
import { handleAdChangeJob, requestAdChange } from './manage';

/** Meta counts these differently from ISO 4217. */
const DIFFERENT = ['HUF', 'TWD', 'IDR', 'COP', 'CRC', 'BHD', 'JOD'];
/** Not in Meta's table, or not known. */
const MISSING = ['KWD', 'OMR', 'TND', 'IQD', 'LYD', 'LKR', 'NPR', 'UGX', 'XOF', 'CLF', 'inr', '', null];
const REFUSED = [...DIFFERENT, ...MISSING];
const FINE = ['INR', 'USD', 'EUR', 'JPY'];

const ID = '33333333-3333-4333-8333-333333333333';
const admin: MetaAdsActor = { accountId: ID, userId: ID, role: 'admin' };
const attempt = { attempts: 1, maxAttempts: 4 };
const adInput = parseAdCreateInput({
  adAccountId: '555', kind: 'whatsapp', name: 'Diwali', dailyBudgetMinor: 50000, countries: ['IN'], primaryText: 'Chat with us',
  imageHash: 'abcdef0123456789abcdef0123456789', publish: true,
})!;
const outcome = (promise: Promise<unknown>) => promise.then(() => 'ok', (e) => (e instanceof MetaAdsError ? e.code : e));
const sends = () => Object.values(h.graph).reduce((n, call) => n + call.mock.calls.length, 0);

const requests: [string, () => Promise<unknown>][] = [
  ['a new ad', () => requestAdCreate(admin, adInput)],
  ['a copy', () => duplicateAdDraft(admin, ID)],
  ['a variant', () => requestAdVariant(admin, { sourceId: ID, name: null, primaryText: 'B', headline: null, description: null, imageHash: 'abc', imageUrl: null, replace: false })],
  ['a daily budget', () => requestAdChange(admin, { objectId: '73', field: 'daily_budget', value: '60000' })],
  ['a lifetime budget', () => requestAdChange(admin, { objectId: '73', field: 'lifetime_budget', value: '95000' })],
];

beforeEach(() => {
  h.writes = [];
  h.settled = [];
  h.intent = null;
  h.draft = {
    id: ID, ad_account_id: '555', page_id: '9', kind: 'whatsapp', name: 'Diwali', daily_budget_minor: BigInt(50000), lifetime_budget_minor: null, currency: null, status: 'created', step: 'adset',
    campaign_id: '1', adset_id: '2', ad_id: '4', format: 'image', start_time: new Date(), end_time: null, created_at: new Date(), countries: ['IN'], genders: [],
    placements: [], places: [], interests: [], locales: [], audience_ids: [], excluded_audience_ids: [], bid_cap_minor: null, publish: true, age_min: 18, age_max: 65,
  };
  h.change = { id: ID, level: 'campaign', object_id: '73', field: 'daily_budget', to_value: '60000', status: 'queued', created_at: new Date() };
  for (const call of Object.values(h.graph)) call.mockReset();
  h.graph.createAdSet.mockRejectedValue(new Error('stop here'));
  h.graph.updateAdObject.mockResolvedValue({ success: true });
});

describe('moneyMatchesMeta', () => {
  it('refuses exactly the currencies of the table that Meta counts differently', () => {
    expect(META_CURRENCY_OFFSETS.size).toBe(66);
    expect([...META_CURRENCY_OFFSETS.keys()].filter((code) => !moneyMatchesMeta(code)).sort()).toEqual([...DIFFERENT].sort());
  });
  it('refuses a currency that is missing from the table or unknown', () => {
    for (const code of [...MISSING, undefined]) expect(moneyMatchesMeta(code), String(code)).toBe(false);
  });
});

describe.each(requests)('%s', (_, request) => {
  it.each(REFUSED)('in %s is refused before anything is stored or queued', async (code) => {
    h.currency = code;
    expect(await outcome(request())).toBe('currency_not_supported');
    expect(h.writes).toEqual([]);
  });
  it.each(FINE)('in %s is stored and queued', async (code) => {
    h.currency = code;
    expect(await outcome(request())).toBe('ok');
    expect(h.writes.some((sql) => /INSERT INTO jobs/.test(sql))).toBe(true);
  });
});

it.each(REFUSED)('pausing, resuming, an end date and a name stay allowed in %s', async (code) => {
  h.currency = code;
  expect(await outcome(requestAdChange(admin, { objectId: '73', field: 'status', value: 'PAUSED' }))).toBe('ok');
  expect(await outcome(requestAdChange(admin, { objectId: '73', field: 'name', value: 'New' }))).toBe('ok');
  h.change = { ...h.change, field: 'status', to_value: 'ACTIVE' };
  await handleAdChangeJob(ID, { changeId: ID }, attempt);
  expect(h.graph.updateAdObject).toHaveBeenCalledTimes(1);
});

describe('the worker, for a draft stored earlier', () => {
  beforeEach(() => { h.draft.status = 'queued'; });

  it.each(REFUSED)('sends nothing in %s and says why', async (code) => {
    h.currency = code;
    for (const step of ['campaign', 'adset', 'creative', 'ad']) {
      h.draft.step = step;
      await handleAdCreateJob(ID, { draftId: ID }, attempt);
    }
    expect(sends()).toBe(0);
    expect(h.settled).toEqual(Array(4).fill(['failed', 'currency_not_supported']));
  });
  it("goes by the draft's own currency when its ad account is no longer linked", async () => {
    h.currency = null;
    h.draft.currency = 'HUF';
    await handleAdCreateJob(ID, { draftId: ID }, attempt);
    expect(sends()).toBe(0);
  });
  it('still looks an unclear send up first', async () => {
    h.currency = 'HUF';
    h.intent = 'unknown';
    h.graph.findCreatedByName.mockResolvedValue([]);
    await handleAdCreateJob(ID, { draftId: ID }, attempt);
    expect(h.graph.findCreatedByName).toHaveBeenCalledTimes(1);
    expect(h.settled).toEqual([['unknown', null]]);
  });
  it.each(FINE)('sends the budget in %s', async (code) => {
    h.currency = code;
    await expect(handleAdCreateJob(ID, { draftId: ID }, attempt)).rejects.toThrow('stop here');
    expect(h.graph.createAdSet.mock.calls[0][2]).toMatchObject({ dailyBudgetMinor: 50000 });
  });
});

describe('the worker, for a budget change stored earlier', () => {
  it.each(REFUSED)('sends nothing in %s', async (code) => {
    h.currency = code;
    for (const field of ['daily_budget', 'lifetime_budget']) {
      h.change = { ...h.change, field };
      await handleAdChangeJob(ID, { changeId: ID }, attempt);
    }
    expect(sends()).toBe(0);
    expect(h.settled).toEqual(Array(2).fill(['failed', null]));
  });
  it.each(FINE)('sends it in %s', async (code) => {
    h.currency = code;
    await handleAdChangeJob(ID, { changeId: ID }, attempt);
    expect(h.graph.updateAdObject).toHaveBeenCalledWith('73', 'token', { daily_budget: '60000' });
  });
});
