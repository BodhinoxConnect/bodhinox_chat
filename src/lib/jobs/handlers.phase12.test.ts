import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  replays: [] as unknown[],
  schedules: [] as string[],
  runs: [] as Record<string, unknown>[],
  versions: [] as { id: string; fallback_policy: unknown }[],
  timedOut: [] as string[],
  versionQueries: [] as unknown[][],
  instant: vi.fn(async () => undefined),
  costSync: vi.fn(async () => undefined),
  spendAlert: vi.fn(async () => false),
  browse: vi.fn(async () => null),
  codAnswer: vi.fn(async () => null),
  voiceStatus: vi.fn(async () => undefined),
  voiceRecords: vi.fn(async () => undefined),
  voiceSweep: vi.fn(async () => 0),
  voiceWallet: vi.fn(async () => undefined),
  voiceTopup: vi.fn(async () => undefined),
  voiceLineCheck: vi.fn(async () => undefined),
  voiceRent: vi.fn(async () => undefined),
  voiceDial: vi.fn(async () => undefined),
  voiceDialPlace: vi.fn(async () => undefined), voiceDialLookup: vi.fn(async () => undefined),
  freeze: vi.fn(async () => undefined),
  codCancel: vi.fn(async () => null),
  codFollowup: vi.fn(async () => 'sent'),
}));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (tx: unknown) => unknown) => op({
    $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => { h.versionQueries.push(values); return h.versions; },
  }),
}));
vi.mock('@/lib/data/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'flow_run_events') return { insert: async () => ({ error: null }) };
      let updating = false;
      let id = '';
      const chain = {
        select: () => chain,
        update: () => { updating = true; return chain; },
        eq: (column: string, value: string) => { if (column === 'id') id = value; return chain; },
        limit: async () => ({ data: h.runs, error: null }),
        then: (resolve: (v: unknown) => unknown) => {
          if (updating) h.timedOut.push(id);
          return resolve({ data: updating ? [{ id }] : h.runs, error: null });
        },
      };
      return chain;
    },
  }),
}));
vi.mock('./scope', () => ({ withJobScope: (_scope: unknown, fn: () => unknown) => fn() }));
vi.mock('./queue', () => ({ enqueueJob: vi.fn() }));
vi.mock('@/lib/whatsapp/process-webhook', () => ({ processWebhook: vi.fn(), processInboundActions: vi.fn() }));
vi.mock('@/lib/automations/engine', () => ({ expireAwaitingReplies: vi.fn(), resumePendingExecution: vi.fn() }));
vi.mock('./scheduled-audience', () => ({ executeScheduledOccurrence: vi.fn(), queueScheduledOccurrence: vi.fn(), recordSkippedOccurrence: vi.fn(), ScheduledAudienceError: class extends Error {} }));
vi.mock('@/lib/flows/fallback', () => ({
  resolveFallbackPolicy: (policy: { on_timeout_hours?: number } | null | undefined) => ({ on_timeout_hours: policy?.on_timeout_hours ?? 24 }),
}));
vi.mock('@/lib/flows/engine', () => ({
  handleFlowTimer: vi.fn(),
  handleFlowReplay: async (payload: unknown) => { h.replays.push(payload); return 'replayed'; },
  staleSince: (run: { last_advanced_at: string }) => run.last_advanced_at,
}));
vi.mock('@/lib/analytics/report-schedules', () => ({
  runReportSchedules: async (accountId: string) => { h.schedules.push(accountId); return []; },
  scheduleReportSchedules: vi.fn(),
}));
vi.mock('@/lib/notifications/instant-email', () => ({ sendInstantAlertEmails: h.instant }));
vi.mock('@/lib/whatsapp/message-cost-sync', () => ({ runMessageCostSync: h.costSync, scheduleMessageCostSync: vi.fn() }));
vi.mock('@/lib/billing/usage-alert-settings', () => ({ runSpendAlert: h.spendAlert }));
vi.mock('@/lib/commerce/browse-reminder-jobs', () => ({ handleBrowseReminderJob: h.browse }));
vi.mock('@/lib/webhooks/deliver', () => ({ deliverQueuedWebhook: vi.fn() }));
vi.mock('@/lib/whatsapp/health-sync', () => ({ HEALTH_SYNC_JOB: 'whatsapp.health_sync', scheduleHealthSync: vi.fn(), syncNumberHealth: vi.fn() }));
vi.mock('@/lib/whatsapp/number-admin', () => ({ NUMBER_DISCONNECTED_REASON: 'whatsapp_number_disconnected' }));

vi.mock('@/lib/integrations/woocommerce/cod-writeback', () => ({ handleStoreCodAnswerJob: h.codAnswer, handleStoreCodCancelJob: h.codCancel }));
vi.mock('@/lib/commerce/cod-followup', () => ({ handleCodFollowupJob: h.codFollowup }));

vi.mock('@/lib/voice/provider-status', () => ({ runVoiceStatus: h.voiceStatus }));
vi.mock('@/lib/voice/telephony/plivo-records', () => ({ runProviderRecords: h.voiceRecords }));
vi.mock('@/lib/voice/sweep', () => ({ runVoiceCallsSweep: h.voiceSweep, scheduleVoiceSweeps: vi.fn(), scheduleProviderRecords: vi.fn() }));
vi.mock('@/lib/voice/wallet/settle', () => ({ settleWallet: h.voiceWallet, scheduleVoiceWallets: vi.fn() }));
vi.mock('@/lib/voice/wallet/rent', () => ({ runVoiceRent: h.voiceRent, scheduleVoiceRent: vi.fn() }));
vi.mock('@/lib/voice/line-check', () => ({ runVoiceLineCheck: h.voiceLineCheck, scheduleVoiceLineChecks: vi.fn() }));
vi.mock('@/lib/voice/outbound-lookup', () => ({ runVoiceDialLookup: h.voiceDialLookup }));
vi.mock('@/lib/voice/outbound-dial', () => ({ runVoiceDial: h.voiceDial, runVoiceDialPlace: h.voiceDialPlace, scheduleVoiceDials: vi.fn() }));
vi.mock('@/lib/billing/voice-topups', () => ({ runVoiceTopupJob: h.voiceTopup }));
vi.mock('@/lib/audience/freeze', () => ({ handleFreezeSegmentJob: h.freeze }));
import { handleJob } from './handlers';
import type { Job } from './queue';

const ACCOUNT = '11111111-1111-4111-8111-11111111111a';
const RUN = '22222222-2222-4222-8222-22222222222b';
const job = (type: string, payload: Record<string, unknown> = {}) =>
  ({ id: 'job-1', type, tenant_id: ACCOUNT, payload, attempts: 1, max_attempts: 3 }) as unknown as Job;

beforeEach(() => {
  Object.assign(h, { replays: [], schedules: [], runs: [], versions: [], timedOut: [], versionQueries: [] });
});

describe('AI call jobs (ca1-d)', () => {
  const lease = () => {};
  it('runs a report of Plivo and the records reader without a workspace', async () => {
    const payload = { receiptId: RUN, look: 0 };
    await handleJob({ ...job('voice.status', payload), tenant_id: null }, lease);
    expect(h.voiceStatus).toHaveBeenCalledExactlyOnceWith(payload, lease);
    await handleJob({ ...job('voice.provider_records'), tenant_id: null }, lease);
    expect(h.voiceRecords).toHaveBeenCalledExactlyOnceWith(lease);
  });
  it('sweeps stuck calls in the workspace of the job only', async () => {
    await handleJob(job('voice.calls_sweep'));
    expect(h.voiceSweep).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
    await expect(handleJob({ ...job('voice.calls_sweep'), tenant_id: null })).rejects.toThrow('Invalid job identifier');
    expect(h.voiceSweep).toHaveBeenCalledTimes(1);
  });
  it('settles the calling balance and a top-up in the workspace of the job only (ca3-a)', async () => {
    await handleJob(job('voice.wallet'));
    expect(h.voiceWallet).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
    const payload = { topupId: RUN };
    await handleJob(job('voice.topup', payload), lease);
    expect(h.voiceTopup).toHaveBeenCalledExactlyOnceWith(ACCOUNT, payload, lease);
    for (const type of ['voice.wallet', 'voice.topup']) await expect(handleJob({ ...job(type), tenant_id: null })).rejects.toThrow('Invalid job identifier');
  });
  it('starts and places a call the AI makes in the workspace of the job only, and passes no rules of its own (ca3-c)', async () => {
    await handleJob(job('voice.dial', { requestId: RUN }));
    await handleJob({ ...job('voice.dial', { requestId: RUN }), attempts: 2 });
    expect(h.voiceDial.mock.calls).toEqual([[ACCOUNT, RUN, false], [ACCOUNT, RUN, true]]);
    await handleJob(job('voice.dial_place', { callId: RUN }));
    expect(h.voiceDialPlace.mock.calls).toEqual([[ACCOUNT, RUN]]);
    await handleJob(job('voice.dial_lookup', { callId: RUN, look: 2 }), lease);
    expect(h.voiceDialLookup.mock.calls).toEqual([[ACCOUNT, RUN, 2, lease]]);
    for (const type of ['voice.dial', 'voice.dial_place', 'voice.dial_lookup']) for (const bad of [job(type), { ...job(type, { requestId: RUN, callId: RUN }), tenant_id: null }])
      await expect(handleJob(bad)).rejects.toThrow('Invalid job identifier');
  });
  it('checks the phone numbers and takes their rent in the workspace of the job only (ca3-b)', async () => {
    for (const [type, run] of [['voice.line_check', h.voiceLineCheck], ['voice.rent', h.voiceRent]] as const) {
      await handleJob(job(type), lease);
      expect(run).toHaveBeenCalledExactlyOnceWith(ACCOUNT, lease);
      await expect(handleJob({ ...job(type), tenant_id: null })).rejects.toThrow('Invalid job identifier');
    }
  });
});

describe('inbox.notification_instant_email', () => {
  it('sends for the job tenant only (v1.3-a)', async () => {
    await handleJob(job('inbox.notification_instant_email'));
    expect(h.instant).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
  });
});

describe('audience.freeze_segment', () => {
  it('fills the list in the job tenant, with the attempt it is on (v3.1-b)', async () => {
    const payload = { listId: RUN, segmentId: RUN };
    await handleJob(job('audience.freeze_segment', payload));
    expect(h.freeze).toHaveBeenCalledExactlyOnceWith(ACCOUNT, payload, { attempts: 1, maxAttempts: 3 });
  });
});

describe('whatsapp.phone_app_email', () => {
  it('is retired: a job left by an older release completes and does nothing (fix-c)', async () => {
    await expect(handleJob(job('whatsapp.phone_app_email', { configId: RUN, stage: 12, anchor: '2027-02-01T00:00:00.000Z' }))).resolves.not.toThrow();
    expect(h.instant).not.toHaveBeenCalled();
    expect(h.versionQueries).toEqual([]);
    await expect(handleJob(job('whatsapp.nope'))).rejects.toThrow('Unsupported job type');
  });
});

describe('whatsapp.message_cost_sync', () => {
  it('checks the spend alert after the figures are in, and not when the sync fails (v1.3-e)', async () => {
    await handleJob(job('whatsapp.message_cost_sync'));
    expect(h.costSync).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
    expect(h.spendAlert).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
    expect(h.costSync.mock.invocationCallOrder[0]).toBeLessThan(h.spendAlert.mock.invocationCallOrder[0]);
    h.costSync.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(handleJob(job('whatsapp.message_cost_sync'))).rejects.toThrow('database unavailable');
    expect(h.spendAlert).toHaveBeenCalledTimes(1);
  });

  it('fails the job when the spend alert fails, so it is retried', async () => {
    h.spendAlert.mockRejectedValueOnce(new Error('database down'));
    await expect(handleJob(job('whatsapp.message_cost_sync'))).rejects.toThrow('database down');
  });
});

describe('commerce.browse_reminder', () => {
  it('a cash on delivery answer goes to its store with a valid order and the attempts of the job (v1.4-d)', async () => {
    await handleJob(job('commerce.store_cod_answer', { orderId: RUN }));
    expect(h.codAnswer).toHaveBeenCalledWith(expect.any(String), { orderId: RUN }, { attempts: expect.any(Number), maxAttempts: expect.any(Number) });
    await expect(handleJob(job('commerce.store_cod_answer', { orderId: 'nope' }))).rejects.toThrow('Invalid job identifier');
    expect(h.codAnswer).toHaveBeenCalledTimes(1);
  });

  it('an unanswered cash on delivery question runs its step, and a store cancel its order (v3.1-f)', async () => {
    const attempts = { attempts: expect.any(Number), maxAttempts: expect.any(Number) };
    for (const step of ['reminder', 'final']) {
      await handleJob(job('commerce.cod_followup', { orderId: RUN, step }));
      expect(h.codFollowup).toHaveBeenLastCalledWith(ACCOUNT, { orderId: RUN, step }, attempts);
    }
    await expect(handleJob(job('commerce.cod_followup', { orderId: RUN, step: 'cancel' }))).rejects.toThrow('Invalid COD follow-up step');
    await expect(handleJob(job('commerce.cod_followup', { orderId: 'nope', step: 'final' }))).rejects.toThrow('Invalid job identifier');
    expect(h.codFollowup).toHaveBeenCalledTimes(2);
    await handleJob(job('commerce.store_cod_cancel', { orderId: RUN }));
    expect(h.codCancel).toHaveBeenCalledExactlyOnceWith(ACCOUNT, { orderId: RUN }, attempts);
  });

  it('runs for the job tenant, and refuses a bad contact id, a malformed key and a key of another contact (v1.4-b)', async () => {
    const key = `${RUN}:20270221`;
    await handleJob(job('commerce.browse_reminder', { contactId: RUN, key }));
    expect(h.browse).toHaveBeenCalledExactlyOnceWith(ACCOUNT, { contactId: RUN, key });
    await expect(handleJob(job('commerce.browse_reminder', { contactId: 'nope', key }))).rejects.toThrow('Invalid job identifier');
    for (const bad of [undefined, RUN, `${RUN}:2027`, `${ACCOUNT}:20270221`])
      await expect(handleJob(job('commerce.browse_reminder', { contactId: RUN, key: bad }))).rejects.toThrow('Invalid browse reminder');
    expect(h.browse).toHaveBeenCalledTimes(1);
  });
});

describe('flow.replay', () => {
  it('replays with the job tenant, the queued seq and node', async () => {
    await handleJob(job('flow.replay', { accountId: ACCOUNT, runId: RUN, seq: 4, nodeKey: 'n1' }));
    expect(h.replays).toEqual([{ accountId: ACCOUNT, runId: RUN, seq: 4, nodeKey: 'n1' }]);
  });

  it('refuses a payload for another workspace or with a bad contract', async () => {
    await expect(handleJob(job('flow.replay', { accountId: '33333333-3333-4333-8333-33333333333c', runId: RUN })))
      .rejects.toThrow('Invalid flow replay contract');
    await expect(handleJob(job('flow.replay', { runId: RUN, seq: '4' }))).rejects.toThrow('Invalid flow replay contract');
    await expect(handleJob(job('flow.replay', { runId: RUN, nodeKey: 7 }))).rejects.toThrow('Invalid flow replay contract');
    await expect(handleJob(job('flow.replay', { runId: 'nope' }))).rejects.toThrow('Invalid job identifier');
    expect(h.replays).toEqual([]);
  });
});

describe('analytics.report_schedules', () => {
  it('runs the due schedules of the job tenant', async () => {
    await handleJob(job('analytics.report_schedules'));
    expect(h.schedules).toEqual([ACCOUNT]);
  });
});

describe('flow.sweep with pinned runs', () => {
  it('times a pinned run out by its version policy, and an unpinned one by the live flow', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    h.runs = [
      // Pinned to a version with a 1-hour timeout although the live flow says 24 hours: times out.
      { id: 'pinned', last_advanced_at: twoHoursAgo, flow_version_id: 'v1', flows: { fallback_policy: { on_timeout_hours: 24 } } },
      // Unpinned, live flow 24 hours: stays.
      { id: 'legacy', last_advanced_at: twoHoursAgo, flow_version_id: null, flows: { fallback_policy: { on_timeout_hours: 24 } } },
      // Unpinned, live flow 1 hour: times out.
      { id: 'legacy-short', last_advanced_at: twoHoursAgo, flow_version_id: null, flows: { fallback_policy: { on_timeout_hours: 1 } } },
    ];
    h.versions = [{ id: 'v1', fallback_policy: { on_timeout_hours: 1 } }];
    await handleJob(job('flow.sweep'));
    expect(h.timedOut.sort()).toEqual(['legacy-short', 'pinned']);
    // Versions are read once, scoped to the job's workspace.
    expect(h.versionQueries).toEqual([[ACCOUNT, ['v1']]]);
  });
});
