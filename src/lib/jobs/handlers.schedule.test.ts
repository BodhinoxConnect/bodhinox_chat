import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// scheduleWork's catch-up bookkeeping (audit 50/56): which range it queues, and that the stored
// minute advances only after every workspace's automation.schedule job is queued.
const h = vi.hoisted(() => ({
  accounts: [] as { account_id: string }[],
  state: [] as { last_minute: Date }[] | Error,
  writes: [] as unknown[][],
  enqueued: [] as { payload: Record<string, unknown>; options: Record<string, unknown> }[],
  enqueueFails: false,
}));

vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('crm_accounts_for_scheduling')) return Promise.resolve(h.accounts);
      if (sql.includes('worker_schedule_state')) return h.state instanceof Error ? Promise.reject(h.state) : Promise.resolve(h.state);
      return Promise.resolve([]);
    },
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('worker_schedule_state')) h.writes.push(values);
      return Promise.resolve(1);
    },
  }),
}));
vi.mock('./queue', () => ({
  enqueueJob: vi.fn(),
  // Every workspace's automation.schedule job in one statement.
  enqueueTenantJobs: vi.fn(async (_type: string, payload: Record<string, unknown>, entries: Record<string, unknown>[]) => {
    if (h.enqueueFails) throw new Error('queue unavailable');
    for (const options of entries) h.enqueued.push({ payload, options });
    return entries.length;
  }),
}));
vi.mock('@/lib/whatsapp/health-sync', () => ({ HEALTH_SYNC_JOB: 'whatsapp.health_sync', scheduleHealthSync: vi.fn(async () => {}), syncNumberHealth: vi.fn() }));
vi.mock('@/lib/inbox/jobs', () => ({ handleInboxJob: vi.fn(), isInboxJob: () => false, scheduleInboxSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/notifications/digest', () => ({ NOTIFICATION_DIGEST_JOB: 'notifications.digest', scheduleNotificationDigests: vi.fn(async () => {}), sendNotificationDigest: vi.fn() }));
vi.mock('@/lib/billing/subscriptions', () => ({ scheduleBillingSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/analytics/reports', () => ({ scheduleReportSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/analytics/report-schedules', () => ({ scheduleReportSchedules: vi.fn(async () => {}), runReportSchedules: vi.fn() }));
vi.mock('@/lib/meta-ads/schedule', () => ({ scheduleMetaAds: vi.fn(async () => {}) }));
vi.mock('@/lib/payments/reconcile-sweep', () => ({ scheduleReconcileSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/fulfilment/sweep', () => ({ scheduleFulfilmentSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/instagram/token-sweep', () => ({ scheduleInstagramSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/instagram/resubscribe', () => ({ scheduleInstagramResubscribe: vi.fn(async () => {}) }));
vi.mock('@/lib/integrations/shopify/resubscribe', () => ({ scheduleShopifyResubscribe: vi.fn(async () => 0), runShopifyResubscribe: vi.fn() }));
vi.mock('@/lib/ai/retention', () => ({ scheduleAiRetention: vi.fn(async () => {}) }));
vi.mock('@/lib/billing/reconciliation', () => ({ scheduleBillingReconcile: vi.fn(async () => {}) }));
vi.mock('@/lib/jobs/usage-housekeeping', () => ({ scheduleUsageHousekeeping: vi.fn(async () => {}) }));
vi.mock('@/lib/billing/usage-alerts', () => ({ scheduleUsageAlerts: vi.fn(async () => 0) }));
vi.mock('@/lib/jobs/workspace-export', () => ({ scheduleWorkspaceExportSweeps: vi.fn(async () => {}) }));
vi.mock('@/lib/jobs/chat-export', () => ({ scheduleChatExportSweeps: vi.fn(async () => 0) }));
vi.mock('@/lib/sequences/jobs', () => ({ SEQUENCES_DUE_JOB: 'sequences.due', scheduleSequenceSweeps: vi.fn(async () => 0), handleSequenceJob: vi.fn() }));
vi.mock('@/lib/whatsapp/phone-app-inactivity', () => ({ schedulePhoneAppInactivity: vi.fn(async () => 0) }));
vi.mock('@/lib/automations/failure-summary', () => ({ scheduleFailureSummaries: vi.fn(async () => 0), runFailureSummary: vi.fn() }));
vi.mock('@/lib/automations/doctor/scan', () => ({ scheduleHealthScans: vi.fn(async () => 0), runHealthScan: vi.fn() }));
vi.mock('@/lib/api-keys/expiry-reminders', () => ({ scheduleApiKeyExpiryReminders: vi.fn(async () => 0), runApiKeyExpiryReminders: vi.fn() }));
vi.mock('@/lib/tasks/deal-closing', () => ({ scheduleDealClosingReminders: vi.fn(async () => 0), runDealClosingReminders: vi.fn() }));
vi.mock('@/lib/voice/sweep', () => ({ scheduleVoiceSweeps: vi.fn(async () => 0), scheduleProviderRecords: vi.fn(async () => 0), runVoiceCallsSweep: vi.fn() }));
vi.mock('@/lib/voice/wallet/settle', () => ({ scheduleVoiceWallets: vi.fn(async () => 0), settleWallet: vi.fn() }));
vi.mock('@/lib/voice/wallet/rent', () => ({ scheduleVoiceRent: vi.fn(async () => 0), runVoiceRent: vi.fn() }));
vi.mock('@/lib/voice/line-check', () => ({ scheduleVoiceLineChecks: vi.fn(async () => 0), runVoiceLineCheck: vi.fn() }));
vi.mock('@/lib/commerce/shop-publish-plans', () => ({ reviveThemePlanJobs: vi.fn(async () => 0) }));
vi.mock('@/lib/instagram/caption-codes', () => ({ scheduleCaptionCodePolls: vi.fn(async () => 0) }));
vi.mock('@/lib/instagram/profile-photo', () => ({ scheduleInstagramPhotoRefresh: vi.fn(async () => 0) }));

import { scheduleFailureSummaries } from '@/lib/automations/failure-summary';
import { scheduleHealthScans } from '@/lib/automations/doctor/scan';
import { scheduleDealClosingReminders } from '@/lib/tasks/deal-closing';
import { reviveThemePlanJobs } from '@/lib/commerce/shop-publish-plans';
import { scheduleCaptionCodePolls } from '@/lib/instagram/caption-codes';
import { scheduleVoiceLineChecks } from '@/lib/voice/line-check';
import { scheduleProviderRecords, scheduleVoiceSweeps } from '@/lib/voice/sweep';
import { scheduleVoiceRent } from '@/lib/voice/wallet/rent';
import { scheduleInstagramPhotoRefresh } from '@/lib/instagram/profile-photo';
import { scheduleWork } from './handlers';
import { schedulePhoneAppInactivity } from '@/lib/whatsapp/phone-app-inactivity';
import { scheduleSequenceSweeps } from '@/lib/sequences/jobs';
import { enqueueTenantJobs } from './queue';

const NOW = new Date('2026-10-15T09:10:20.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  h.accounts = [{ account_id: A }, { account_id: B }];
  h.state = [];
  h.writes = [];
  h.enqueued = [];
  h.enqueueFails = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('[audit-50/56] scheduleWork catch-up', () => {
  it('queues every minute since the last one queued, then advances the stored minute', async () => {
    h.state = [{ last_minute: new Date('2026-10-15T09:05:00.000Z') }];
    await scheduleWork();
    expect(h.enqueued.map((e) => e.payload)).toEqual([
      { minute: '2026-10-15T09:10:00.000Z', from: '2026-10-15T09:06:00.000Z' },
      { minute: '2026-10-15T09:10:00.000Z', from: '2026-10-15T09:06:00.000Z' },
    ]);
    expect(h.enqueued.map((e) => e.options.tenantId)).toEqual([A, B]);
    // The per-workspace dedupe keys are unchanged by the batched insert.
    const window = Math.floor(NOW.getTime() / 30_000);
    expect(h.enqueued.map((e) => e.options.dedupeKey)).toEqual([`schedule:${A}:${window}`, `schedule:${B}:${window}`]);
    expect(vi.mocked(enqueueTenantJobs).mock.calls.filter(([type]) => type === 'automation.schedule')).toHaveLength(1);
    expect(h.writes).toEqual([[new Date('2026-10-15T09:10:00.000Z')]]);
  });

  it('keeps scheduling when the phone-app inactivity check fails (v1.1-e)', async () => {
    vi.mocked(schedulePhoneAppInactivity).mockRejectedValueOnce(new Error('database unavailable'));
    await scheduleWork();
    expect(console.error).toHaveBeenCalledWith('[worker] phone app inactivity scheduling failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalled();
    expect(h.enqueued).toHaveLength(2);
  });

  it('looks for planned shop designs whose job died on every pass, and keeps scheduling when that fails', async () => {
    vi.mocked(reviveThemePlanJobs).mockRejectedValueOnce(new Error('database unavailable'));
    vi.mocked(scheduleSequenceSweeps).mockClear();
    await scheduleWork();
    expect(reviveThemePlanJobs).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith('[worker] planned shop design retry failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
  });

  it('offers the automation health check on every pass, and keeps scheduling when it fails (v1.5-k)', async () => {
    await scheduleWork();
    expect(scheduleHealthScans).toHaveBeenCalledTimes(1);
    vi.mocked(scheduleHealthScans).mockRejectedValueOnce(new Error('database unavailable'));
    vi.mocked(scheduleSequenceSweeps).mockClear();
    await scheduleWork();
    expect(console.error).toHaveBeenCalledWith('[worker] automation health scheduling failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
  });

  it('offers the summary of failed automations on every pass, and keeps scheduling when it fails (v1.3-d)', async () => {
    await scheduleWork();
    expect(scheduleFailureSummaries).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalledWith('[worker] failure summary scheduling failed');
    vi.mocked(scheduleFailureSummaries).mockRejectedValueOnce(new Error('database unavailable'));
    vi.mocked(scheduleSequenceSweeps).mockClear();
    await scheduleWork();
    expect(console.error).toHaveBeenCalledWith('[worker] failure summary scheduling failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
  });

  it('offers the deal closing reminders on every pass, and keeps scheduling when they fail (v1.3-i)', async () => {
    vi.mocked(scheduleDealClosingReminders).mockClear();
    await scheduleWork();
    expect(scheduleDealClosingReminders).toHaveBeenCalledTimes(1);
    vi.mocked(scheduleDealClosingReminders).mockRejectedValueOnce(new Error('database unavailable'));
    vi.mocked(scheduleSequenceSweeps).mockClear();
    await scheduleWork();
    expect(console.error).toHaveBeenCalledWith('[worker] deal closing scheduling failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
  });

  it('offers the caption-code polls on every pass, and keeps scheduling when they fail (v2.4-d)', async () => {
    vi.mocked(scheduleCaptionCodePolls).mockClear();
    await scheduleWork();
    expect(scheduleCaptionCodePolls).toHaveBeenCalledTimes(1);
    vi.mocked(scheduleCaptionCodePolls).mockRejectedValueOnce(new Error('database unavailable'));
    vi.mocked(scheduleSequenceSweeps).mockClear();
    await scheduleWork();
    expect(console.error).toHaveBeenCalledWith('[worker] instagram caption code scheduling failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
  });

  it('offers the AI call sweep and the Plivo records on every pass; neither stops the other or the rest (ca1-d)', async () => {
    for (const [failing, other, line] of [
      [scheduleVoiceSweeps, scheduleProviderRecords, '[worker] voice sweep scheduling failed'],
      [scheduleProviderRecords, scheduleVoiceSweeps, '[worker] voice provider records scheduling failed'],
      // ca3-b
      [scheduleVoiceLineChecks, scheduleVoiceSweeps, '[worker] voice line check scheduling failed'],
      [scheduleVoiceRent, scheduleVoiceLineChecks, '[worker] voice rent scheduling failed'],
    ] as const) {
      for (const fn of [failing, other, scheduleSequenceSweeps]) vi.mocked(fn).mockClear();
      vi.mocked(failing).mockRejectedValueOnce(new Error('database unavailable'));
      await scheduleWork();
      expect(console.error).toHaveBeenCalledWith(line);
      expect(other).toHaveBeenCalledTimes(1);
      expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
    }
  });

  it('offers the Instagram photo refresh on every pass, and keeps scheduling when it fails', async () => {
    vi.mocked(scheduleInstagramPhotoRefresh).mockClear();
    vi.mocked(scheduleInstagramPhotoRefresh).mockRejectedValueOnce(new Error('database unavailable'));
    vi.mocked(scheduleSequenceSweeps).mockClear();
    await scheduleWork();
    expect(scheduleInstagramPhotoRefresh).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith('[worker] instagram photo refresh scheduling failed');
    expect(scheduleSequenceSweeps).toHaveBeenCalledTimes(1);
  });

  it('offers due sequence messages on every pass (Stage 5)', async () => {
    await scheduleWork();
    expect(scheduleSequenceSweeps).toHaveBeenCalled();
  });

  it('starts from the current minute with no stored state', async () => {
    await scheduleWork();
    expect(h.enqueued[0].payload).toEqual({ minute: '2026-10-15T09:10:00.000Z', from: '2026-10-15T09:10:00.000Z' });
    expect(h.writes).toHaveLength(1);
  });

  it('keeps the stored minute when a workspace could not be queued, so the next pass covers the range again', async () => {
    h.state = [{ last_minute: new Date('2026-10-15T09:05:00.000Z') }];
    h.enqueueFails = true;
    await expect(scheduleWork()).rejects.toThrow('queue unavailable');
    expect(h.writes).toEqual([]);
  });

  it('caps the catch-up at 60 minutes and logs the skipped gap without tenant data', async () => {
    h.state = [{ last_minute: new Date('2026-10-15T06:00:00.000Z') }];
    await scheduleWork();
    expect(h.enqueued[0].payload).toEqual({ minute: '2026-10-15T09:10:00.000Z', from: '2026-10-15T08:11:00.000Z' });
    expect(console.error).toHaveBeenCalledWith('[worker] automation schedule gap longer than the catch-up window', { skippedMinutes: 130 });
  });

  it('schedules only the current minute and stores nothing when the state table is unreadable (before its migration)', async () => {
    h.state = new Error('relation "worker_schedule_state" does not exist');
    await scheduleWork();
    expect(h.enqueued[0].payload).toEqual({ minute: '2026-10-15T09:10:00.000Z', from: '2026-10-15T09:10:00.000Z' });
    expect(h.writes).toEqual([]);
  });
});
