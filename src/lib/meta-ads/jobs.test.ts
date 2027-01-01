import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ queryRaw: vi.fn(), executeRaw: vi.fn() }));
const handlers = vi.hoisted(() => ({
  page: vi.fn(), fetch: vi.fn(), sync: vi.fn(), insights: vi.fn(), capi: vi.fn(), objects: vi.fn(), change: vi.fn(),
  create: vi.fn(), rules: vi.fn(), deals: vi.fn(), audiences: vi.fn(), followup: vi.fn(), sheet: vi.fn(), lost: vi.fn(),
}));
const plan = vi.hoisted(() => ({ metaAds: true, checked: [] as string[] }));
vi.mock('@/lib/billing/feature-gate', () => ({
  planIncludes: async (accountId: string, feature: string) => { plan.checked.push(`${accountId}:${feature}`); return plan.metaAds; },
}));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => db.queryRaw(strings.join('?'), values),
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => db.executeRaw(strings.join('?'), values),
  }),
}));
vi.mock('./leads', () => ({
  PAGE_WEBHOOK_PROVIDER: 'meta_page',
  handlePageWebhookJob: handlers.page,
  handleLeadgenFetchJob: handlers.fetch,
  handleLeadsSyncJob: handlers.sync,
}));
vi.mock('./lead-followup', () => ({ handleLeadFollowupJob: handlers.followup }));
vi.mock('./lead-sheet', () => ({ handleLeadSheetJob: handlers.sheet, settleLostLeadSheets: handlers.lost }));
vi.mock('./insights', () => ({ handleInsightsSyncJob: handlers.insights }));
vi.mock('./capi', () => ({ handleCapiEventJob: handlers.capi }));
vi.mock('./manage', () => ({ handleAdObjectsSyncJob: handlers.objects, handleAdChangeJob: handlers.change }));
vi.mock('./create', () => ({ handleAdCreateJob: handlers.create }));
vi.mock('./rules', () => ({ handleAdRulesJob: handlers.rules }));
vi.mock('./deal-events', () => ({ handleDealEventsJob: handlers.deals }));
vi.mock('./audiences', () => ({ handleAudienceSyncJob: handlers.audiences }));
import { handleMetaAdsJob, handleMetaPageWebhookJob, isMetaAdsJob } from './jobs';

const ACCOUNT = '6f1c2d3e-0000-4000-8000-0000000000aa';
const RECEIPT = '6f1c2d3e-0000-4000-8000-0000000000dd';

beforeEach(() => {
  vi.clearAllMocks();
  plan.metaAds = true;
  plan.checked = [];
});

describe('meta ads job router', () => {
  it('routes each tenant job type to its handler', async () => {
    await handleMetaAdsJob(ACCOUNT, 'meta.leadgen_fetch', { leadId: 'x' });
    await handleMetaAdsJob(ACCOUNT, 'meta.leads_sync', {});
    await handleMetaAdsJob(ACCOUNT, 'meta.insights_sync', {});
    await handleMetaAdsJob(ACCOUNT, 'meta.capi_event', { capiEventId: 'e' }, { attempts: 2, maxAttempts: 5 });
    await handleMetaAdsJob(ACCOUNT, 'meta.ad_objects_sync', {});
    await handleMetaAdsJob(ACCOUNT, 'meta.ad_change', { changeId: 'c' }, { attempts: 1, maxAttempts: 4 });
    expect(handlers.objects).toHaveBeenCalledWith(ACCOUNT);
    expect(handlers.change).toHaveBeenCalledWith(ACCOUNT, { changeId: 'c' }, { attempts: 1, maxAttempts: 4 });
    expect(handlers.fetch).toHaveBeenCalledWith(ACCOUNT, { leadId: 'x' });
    expect(handlers.sync).toHaveBeenCalledWith(ACCOUNT, {});
    expect(handlers.insights).toHaveBeenCalledWith(ACCOUNT, {});
    expect(handlers.capi).toHaveBeenCalledWith(ACCOUNT, { capiEventId: 'e' }, { attempts: 2, maxAttempts: 5 });
  });

  it('routes the lead auto-reply, on any plan (its handler settles the row itself), and refuses another workspace', async () => {
    plan.metaAds = false;
    await handleMetaAdsJob(ACCOUNT, 'meta.lead_followup', { accountId: ACCOUNT, leadId: 'x' }, { attempts: 3, maxAttempts: 3 });
    expect(handlers.followup).toHaveBeenCalledWith(ACCOUNT, { accountId: ACCOUNT, leadId: 'x' }, { attempts: 3, maxAttempts: 3 });
    await expect(handleMetaAdsJob(ACCOUNT, 'meta.lead_followup', { accountId: RECEIPT, leadId: 'x' })).rejects.toThrow('tenant mismatch');
    expect(handlers.followup).toHaveBeenCalledTimes(1);
  });

  it('routes a lead to its Google Sheet on any plan (its handler settles the row itself), and refuses another workspace', async () => {
    plan.metaAds = false;
    await handleMetaAdsJob(ACCOUNT, 'meta.lead_sheet', { accountId: ACCOUNT, leadId: 'x' }, { attempts: 1, maxAttempts: 8 });
    expect(handlers.sheet).toHaveBeenCalledWith(ACCOUNT, { accountId: ACCOUNT, leadId: 'x' }, { attempts: 1, maxAttempts: 8 });
    await expect(handleMetaAdsJob(ACCOUNT, 'meta.lead_sheet', { accountId: RECEIPT, leadId: 'x' })).rejects.toThrow('tenant mismatch');
  });

  it('the lead sync first settles sheet rows a dead worker left, only while the switch is on, and runs whatever comes of it', async () => {
    await handleMetaAdsJob(ACCOUNT, 'meta.leads_sync', {});
    expect(handlers.lost).not.toHaveBeenCalled();
    vi.stubEnv('AD_LEAD_SHEET_ENABLED', 'true');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    handlers.lost.mockRejectedValueOnce(new Error('database gone'));
    try { await handleMetaAdsJob(ACCOUNT, 'meta.leads_sync', {}); } finally { vi.unstubAllEnvs(); }
    expect(handlers.lost).toHaveBeenCalledWith(ACCOUNT);
    expect(handlers.sync).toHaveBeenCalledTimes(2);
  });

  it('rejects unknown types, the account-less webhook type and a tenant mismatch', async () => {
    await expect(handleMetaAdsJob(ACCOUNT, 'meta.nope', {})).rejects.toThrow('Unsupported job type');
    await expect(handleMetaAdsJob(ACCOUNT, 'meta.page_webhook', {})).rejects.toThrow('Unsupported job type');
    await expect(handleMetaAdsJob(ACCOUNT, 'meta.insights_sync', { accountId: RECEIPT })).rejects.toThrow('tenant mismatch');
    expect(handlers.insights).not.toHaveBeenCalled();
    expect(isMetaAdsJob('meta.capi_event')).toBe(true);
    expect(isMetaAdsJob('metadata.x')).toBe(false);
  });
});

describe('meta ads jobs on a plan without meta_ads', () => {
  it('finishes the jobs that act on Meta for the workspace without doing anything', async () => {
    plan.metaAds = false;
    for (const type of ['meta.ad_rules', 'meta.audience_sync', 'meta.deal_events', 'meta.insights_sync']) {
      await expect(handleMetaAdsJob(ACCOUNT, type, {})).resolves.toBeUndefined();
    }
    for (const fn of [handlers.rules, handlers.audiences, handlers.deals, handlers.insights]) expect(fn).not.toHaveBeenCalled();
    expect(plan.checked).toEqual(Array(4).fill(`${ACCOUNT}:meta_ads`));
  });

  it('keeps leads, the object mirror, queued changes and creations, and conversion settling running', async () => {
    plan.metaAds = false;
    await handleMetaAdsJob(ACCOUNT, 'meta.leadgen_fetch', { leadId: 'x' });
    await handleMetaAdsJob(ACCOUNT, 'meta.leads_sync', {});
    await handleMetaAdsJob(ACCOUNT, 'meta.ad_objects_sync', {});
    await handleMetaAdsJob(ACCOUNT, 'meta.ad_change', { changeId: 'c' });
    await handleMetaAdsJob(ACCOUNT, 'meta.ad_create', { draftId: 'd' });
    await handleMetaAdsJob(ACCOUNT, 'meta.capi_event', { capiEventId: 'e' });
    for (const fn of [handlers.fetch, handlers.sync, handlers.objects, handlers.change, handlers.create, handlers.capi]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
    expect(plan.checked).toEqual([]);
  });

  it('runs the gated jobs when the plan includes meta_ads', async () => {
    await handleMetaAdsJob(ACCOUNT, 'meta.ad_rules', {});
    await handleMetaAdsJob(ACCOUNT, 'meta.deal_events', {});
    expect(handlers.rules).toHaveBeenCalledWith(ACCOUNT);
    expect(handlers.deals).toHaveBeenCalledWith(ACCOUNT);
  });
});

describe('meta.page_webhook', () => {
  it('processes a pending receipt once and marks it processed', async () => {
    db.queryRaw.mockResolvedValueOnce([{ payload: { object: 'page' }, status: 'pending' }]);
    await handleMetaPageWebhookJob({ receiptId: RECEIPT });
    expect(db.queryRaw.mock.calls[0][1]).toEqual([RECEIPT, 'meta_page']);
    expect(handlers.page).toHaveBeenCalledWith({ object: 'page' });
    expect(db.executeRaw.mock.calls[0][0]).toContain("SET status='processed'");
  });

  it('skips a processed or missing receipt', async () => {
    db.queryRaw.mockResolvedValueOnce([{ payload: {}, status: 'processed' }]).mockResolvedValueOnce([]);
    await handleMetaPageWebhookJob({ receiptId: RECEIPT });
    await handleMetaPageWebhookJob({ receiptId: RECEIPT });
    expect(handlers.page).not.toHaveBeenCalled();
    expect(db.executeRaw).not.toHaveBeenCalled();
  });

  it('leaves the receipt pending when processing fails, and rejects a bad id', async () => {
    db.queryRaw.mockResolvedValueOnce([{ payload: {}, status: 'pending' }]);
    handlers.page.mockRejectedValueOnce(new Error('db down'));
    await expect(handleMetaPageWebhookJob({ receiptId: RECEIPT })).rejects.toThrow('db down');
    expect(db.executeRaw).not.toHaveBeenCalled();
    await expect(handleMetaPageWebhookJob({ receiptId: "x' OR 1=1" })).rejects.toThrow('Invalid job identifier');
  });
});
