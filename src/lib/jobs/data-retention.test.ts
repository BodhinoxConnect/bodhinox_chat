import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  statements: [] as { sql: string; values: unknown[] }[],
  results: new Map<string, number[]>(),
  accounts: [] as { account_id: string }[],
  contexts: [] as unknown[],
  failKind: null as string | null,
  supportRows: [] as { id: string; object_key: string }[][],
  deletedObjects: [] as { accountId: string; keys: string[] }[],
  failObjects: false,
  apiLogCutoff: [] as { id: string; at: string }[],
  deletedUsers: [] as { id: string }[],
}));

const KINDS: [string, string][] = [['UPDATE voice_webhook_receipts', 'voiceProviderReceiptsClosed'], ['DELETE FROM voice_webhook_receipts', 'voiceProviderReceipts'], ['voice_internal_receipts', 'voiceReceipts'], ['voice_call_tokens', 'voiceCallTokens'], ['email_tool_pushes', 'emailToolPushes'], ['instagram_insights_daily', 'instagramInsights'], ['shop_link_page_clicks', 'linkPageClicks'], ['instagram_comment_catchup_runs', 'catchupRuns'], ['web_form_drafts', 'webFormDrafts'], ['shop_product_views', 'productViews'], ['crm_sync_log', 'crmSyncLog'], ['contact_nudges', 'contactNudges'], ['send_guard_ledger', 'sendGuardLedger'], ['automation_health_runs', 'automationHealthRuns'], ['chat_link_clicks', 'chatLinkClicks'], ['UPDATE audit_logs', 'auditIps'], ['(created_at, id) <=', 'apiLogCap'], ['api_request_log', 'apiLog'], ['webhook_failed_payloads', 'failedPayloads'], ['instagram_comment_actions', 'commentActions'], ['DELETE FROM incoming_hook_receipts', 'hookReceipts'], ['incoming_hook_receipts', 'hookFields'], ['web_chat_sessions', 'webchatSessions'], ['web_visitors', 'webchatVisitors'], ['web_popup_codes', 'popupCodes'], ['support_attachments', 'supportFiles'], ['support_drafts', 'supportDrafts'],
  ['support_link_receipts', 'supportReceipts'], ['outbox_events', 'outbox'], ['outbound_intents', 'intents'], ['domain_events', 'events'],
  ['auth_sessions', 'sessions'], ['auth_known_devices', 'knownDevices'], ['auth_mfa_challenges', 'mfaChallenges'], ['status_subscribers', 'statusSubscribers'], ['status_deliveries', 'statusDeliveries'], ['auth_rate_limits', 'rateLimits'], ['webhook_receipts', 'receipts'], ['type = ANY', 'scheduleJobs'],
  ["status='failed'", 'failed'], ["status='done'", 'done']];
const kind = (sql: string) => KINDS.find(([needle]) => sql.includes(needle))?.[1] ?? 'schedule';
const exec = async (s: TemplateStringsArray, ...values: unknown[]) => {
  const sql = s.join('?');
  h.statements.push({ sql, values });
  if (h.failKind && kind(sql) === h.failKind) throw Object.assign(new Error('permission denied for table'), { code: '42501' });
  return h.results.get(kind(sql))?.shift() ?? (kind(sql) === 'schedule' ? 1 : 0);
};
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({ $executeRaw: exec, $queryRaw: async () => h.accounts }),
  getAuthPrisma: () => ({ $executeRaw: exec, $queryRaw: async () => h.deletedUsers }),
}));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => {
    h.contexts.push(ctx);
    return fn({ $executeRaw: exec, $queryRaw: async (s: TemplateStringsArray) =>
      (s.join('?').includes('FROM api_request_log') ? h.apiLogCutoff : h.supportRows.shift() ?? []) });
  },
}));
const recordings = vi.hoisted(() => ({ sweep: vi.fn<(accountId: string) => Promise<number>>(async () => 0) }));
vi.mock('@/lib/calls/recordings', () => ({ sweepCallRecordings: recordings.sweep }));
const voice = vi.hoisted(() => ({ sweep: vi.fn<(accountId: string) => Promise<number>>(async () => 0) }));
vi.mock('@/lib/voice/retention', () => ({ sweepVoiceData: voice.sweep }));
const revoked = vi.hoisted(() => ({ sweep: vi.fn<(accountId: string) => Promise<number>>(async () => 0) }));
vi.mock('@/lib/whatsapp/message-revoke', () => ({ sweepRevokedMedia: revoked.sweep }));
vi.mock('@/lib/support/objects', () => ({
  deleteSupportObjects: async (accountId: string, keys: string[]) => {
    if (h.failObjects) throw new Error('S3 down');
    h.deletedObjects.push({ accountId, keys });
  },
}));

import { DATA_RETENTION, SCHEDULE_JOB_TYPES, resetDataRetentionScheduleForTests, runDataRetentionSweep, scheduleDataRetention } from './data-retention';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  resetDataRetentionScheduleForTests();
  h.statements = [];
  h.results = new Map();
  h.accounts = [];
  h.contexts = [];
  h.failKind = null;
  h.supportRows = [];
  h.deletedObjects = [];
  h.failObjects = false;
  h.apiLogCutoff = [];
  h.deletedUsers = [];
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

describe('[SEC-01] data retention sweep', () => {
  it('runs every other step when one fails, logs only the step and its code, and still fails the job', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.failKind = 'sessions';
    h.results.set('rateLimits', [4]);
    h.results.set('failed', [3]);
    await expect(runDataRetentionSweep()).rejects.toMatchObject({ name: 'RetentionStepsFailedError', steps: ['auth_sessions'] });
    // Steps after the failing one still ran.
    expect(h.statements.some((st) => st.sql.includes('auth_rate_limits'))).toBe(true);
    expect(errors).toHaveBeenCalledWith('[data-retention] step failed', { step: 'auth_sessions', category: 'Error', code: '42501' });
    expect(JSON.stringify(errors.mock.calls)).not.toContain('permission denied');
  });

  it('prunes the hourly phone-app check as a scheduler job (v1.1-e)', () => {
    expect(SCHEDULE_JOB_TYPES).toContain('whatsapp.phone_app_inactivity');
    expect(SCHEDULE_JOB_TYPES).toContain('automations.failure_summary');
    expect(SCHEDULE_JOB_TYPES).toContain('deals.closing_reminders');
    // ca1-d: one row a minute per workspace with a stuck call, and one every two minutes. ca3-a: up to three per call.
    expect(SCHEDULE_JOB_TYPES).toEqual(expect.arrayContaining(['voice.calls_sweep', 'voice.provider_records', 'voice.wallet', 'voice.rent', 'voice.line_check', 'voice.dial', 'voice.dial_place', 'voice.dial_lookup']));
    for (const type of ['voice.status', 'voice.topup']) expect(SCHEDULE_JOB_TYPES).not.toContain(type);
  });

  it('finishes Plivo reports still open after a day without their number, then deletes all after 30 days (ca1-d)', async () => {
    h.results.set('voiceProviderReceiptsClosed', [DATA_RETENTION.batchSize, 2]);
    h.results.set('voiceProviderReceipts', [6]);
    expect(await runDataRetentionSweep()).toMatchObject({ voiceProviderReceiptsClosed: DATA_RETENTION.batchSize + 2, voiceProviderReceipts: 6 });
    const steps = h.statements.filter((s) => s.sql.includes('voice_webhook_receipts'));
    expect(steps.map((s) => kind(s.sql))).toEqual(['voiceProviderReceiptsClosed', 'voiceProviderReceiptsClosed', 'voiceProviderReceipts']);
    expect(steps[0].sql).toContain("outcome='unseen', processed_at=now(), caller_number=NULL");
    expect(steps[0].sql).toContain('processed_at IS NULL AND received_at < now() - make_interval(hours');
    expect(steps[0].values).toEqual([24, DATA_RETENTION.batchSize]);
    // The records reader looks back 30 days: a receipt deleted sooner would be made and settled a second time.
    expect(steps[2].values).toEqual([30, DATA_RETENTION.batchSize]);
  });

  it('queues one tenantless sweep per hour', async () => {
    const now = Date.parse('2026-11-20T06:42:00Z');
    expect(await scheduleDataRetention(now)).toBe(1);
    expect(h.statements[0].sql).not.toContain('tenant_id');
    expect(h.statements[0].values).toEqual(['data.retention_sweep', 'data-retention:2026-11-20T06:00:00.000Z']);
    expect(await scheduleDataRetention(now + 10 * 60_000)).toBe(0);
  });

  it('deletes only finished jobs, processed receipts and old events, in bounded batches', async () => {
    h.results.set('done', [DATA_RETENTION.batchSize, 7]);
    h.results.set('failed', [3]);
    h.results.set('receipts', [DATA_RETENTION.batchSize, DATA_RETENTION.batchSize, 0]);
    h.results.set('outbox', [5, 9]);
    h.accounts = [{ account_id: A }, { account_id: 'bad' }, { account_id: B }];
    const result = await runDataRetentionSweep();
    expect(result).toEqual({ doneJobs: DATA_RETENTION.batchSize + 7, scheduleJobs: 0, failedJobs: 3, webhookReceipts: 2 * DATA_RETENTION.batchSize,
      outboxEvents: 14, outboundIntents: 0, domainEvents: 0, supportFiles: 0, supportDrafts: 0, supportReceipts: 0, voiceProviderReceiptsClosed: 0, voiceProviderReceipts: 0,
      authSessions: 0, rateLimits: 0, webchatOrphans: 0, webPopupCodes: 0, callRecordings: 0, voiceData: 0, revokedMedia: 0, incomingHookReceipts: 0, instagramCommentActions: 0, instagramCommentCatchupRuns: 0,
      apiRequestLogs: 0, webhookFailedPayloads: 0, auditIps: 0, chatLinkClicks: 0, productViews: 0, contactNudges: 0, sendGuardLedger: 0, automationHealthRuns: 0, crmSyncLog: 0, webFormDrafts: 0, linkPageClicks: 0, instagramInsights: 0, emailToolPushes: 0, knownDevices: 0, mfaChallenges: 0, statusSubscribers: 0, statusDeliveries: 0, voiceReceipts: 0, voiceCallTokens: 0 });
    const sql = h.statements.map((s) => s.sql);
    expect(sql.filter((q) => q.includes('FROM jobs')).every((q) => /status='(done|failed)'/.test(q))).toBe(true);
    expect(sql.some((q) => /pending|running/.test(q))).toBe(false);
    expect(sql.filter((q) => /\bwebhook_receipts/.test(q)).every((q) => q.includes("status='processed'"))).toBe(true);
    // Each workspace's events are deleted inside its own tenant scope, with its id in the filter.
    const a = { accountId: A, role: 'owner' }, b = { accountId: B, role: 'owner' };
    // outbox, send records, event feed, Khaga Support files (one empty look), Khaga Support drafts, website chat orphans, website pop-up codes,
    // incoming webhook receipts, Instagram comment actions, Instagram comment catch-up runs, chat link clicks, API request log (age, then cap), failed webhook payloads, audit IPs, shop product views, contact nudges, counted marketing sends, automation health runs, CRM log, web form drafts, link page clicks, Instagram account insights, Mailchimp pushes, voice call tokens
    expect(h.contexts).toEqual([...Array(25).fill(a), ...Array(25).fill(b)]);
    const outbox = h.statements.filter((s) => s.sql.includes('outbox_events'));
    expect(outbox.map((s) => s.values[0])).toEqual([A, B]);
  });

  it('prunes final send records, old events, scheduler jobs, expired sessions and spent rate limits; never uncertain sends', async () => {
    h.results.set('scheduleJobs', [40]);
    h.results.set('intents', [2, 3]);
    h.results.set('events', [4]);
    h.results.set('sessions', [6]);
    h.results.set('rateLimits', [8]);
    h.results.set('knownDevices', [9]);
    h.results.set('mfaChallenges', [3]);
    h.accounts = [{ account_id: A }, { account_id: B }];
    const result = await runDataRetentionSweep();
    expect(result).toMatchObject({ scheduleJobs: 40, outboundIntents: 5, domainEvents: 4, authSessions: 6, rateLimits: 8, knownDevices: 9, mfaChallenges: 3 });
    const of = (k: string) => h.statements.filter((s) => kind(s.sql) === k);
    // Send records: per workspace, final states only, 30 days.
    expect(of('intents').map((s) => s.values[0])).toEqual([A, B]);
    for (const { sql, values } of of('intents')) {
      expect(sql).toContain("status IN ('accepted','failed')");
      expect(sql).not.toMatch(/dispatching|unknown|pending/);
      expect(values).toContain(DATA_RETENTION.outboundIntentDays);
    }
    expect(of('events').map((s) => s.values)).toEqual([[A, 400, DATA_RETENTION.batchSize], [B, 400, DATA_RETENTION.batchSize]]);
    expect(h.contexts.filter((c) => (c as { accountId: string }).accountId === A)).toHaveLength(25);
    expect(of('scheduleJobs')[0].values[0]).toEqual(expect.arrayContaining(['automation.schedule', 'inbox.notification_push']));
    expect(of('scheduleJobs')[0].values[1]).toBe(2);
    expect(of('scheduleJobs')[0].sql).toContain("status='done'");
    expect(of('sessions')[0].sql).toContain('expires_at < now()');
    expect(of('rateLimits')[0].sql).toContain('reset_at < now()');
    // v1.4-p: browsers not used to sign in for 180 days.
    expect(of('knownDevices')[0].sql).toContain('last_seen_at < now()');
    expect(of('knownDevices')[0].values).toEqual([180, DATA_RETENTION.batchSize]);
    expect(of('mfaChallenges')[0].sql).toContain("expires_at < now() - interval '1 day'");
  });

  it('removes Khaga Support files (objects before rows), old drafts and old link receipts', async () => {
    h.accounts = [{ account_id: A }];
    h.supportRows = [[{ id: 'f1', object_key: 'k1' }, { id: 'f2', object_key: 'k2' }]];
    h.results.set('supportFiles', [2]);
    h.results.set('supportDrafts', [3]);
    h.results.set('supportReceipts', [4]);
    const result = await runDataRetentionSweep();
    expect(result).toMatchObject({ supportFiles: 2, supportDrafts: 3, supportReceipts: 4 });
    expect(h.deletedObjects).toEqual([{ accountId: A, keys: ['k1', 'k2'] }]);
    const of = (k: string) => h.statements.filter((s) => kind(s.sql) === k);
    expect(of('supportFiles')[0].values).toEqual([A, ['f1', 'f2']]);
    expect(of('supportDrafts')[0].sql).toContain('account_memberships');
    expect(of('supportDrafts')[0].values).toEqual([A, DATA_RETENTION.supportDraftDays]);
    expect(of('supportReceipts')[0].values).toEqual([DATA_RETENTION.supportReceiptDays, DATA_RETENTION.batchSize]);
  });

  it('keeps Khaga Support rows when their objects cannot be deleted, and fails the job', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.accounts = [{ account_id: A }];
    h.supportRows = [[{ id: 'f1', object_key: 'k1' }]];
    h.failObjects = true;
    await expect(runDataRetentionSweep()).rejects.toMatchObject({ steps: ['support_files'] });
    expect(h.statements.some((s) => kind(s.sql) === 'supportFiles')).toBe(false);
  });

  it('removes website chat visitors and sessions that never chatted, per workspace, after 30 days', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('webchatSessions', [2, 0]);
    h.results.set('webchatVisitors', [3, 1]);
    const result = await runDataRetentionSweep();
    expect(result.webchatOrphans).toBe(6);
    const of = (k: string) => h.statements.filter((s) => kind(s.sql) === k);
    expect(of('webchatSessions').map((s) => s.values)).toEqual([[A, 30, DATA_RETENTION.batchSize], [B, 30, DATA_RETENTION.batchSize]]);
    expect(of('webchatVisitors').map((s) => s.values[0])).toEqual([A, B]);
    for (const { sql } of [...of('webchatSessions'), ...of('webchatVisitors')]) {
      expect(sql).toContain('contact_id IS NULL');
      expect(sql).toContain('last_seen_at < now()');
    }
    expect(DATA_RETENTION.webchatOrphanDays).toBe(30);
  });

  it('removes website pop-up codes nobody claimed 30 days after they expired, per workspace (v2.2-f)', async () => {
    h.accounts = [{ account_id: A }];
    h.results.set('popupCodes', [4]);
    expect((await runDataRetentionSweep()).webPopupCodes).toBe(4);
    const [statement] = h.statements.filter((s) => kind(s.sql) === 'popupCodes');
    expect(statement.values).toEqual([A, 30, DATA_RETENTION.batchSize]);
    expect(statement.sql).toContain('claimed_at IS NULL');
  });

  it('removes shop product views after 30 days and settled nudges after 400, per workspace (v1.4-b)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('productViews', [2, 1]);
    h.results.set('contactNudges', [4, 0]);
    expect(await runDataRetentionSweep()).toMatchObject({ productViews: 3, contactNudges: 4 });
    const of = (name: string) => h.statements.filter((s) => kind(s.sql) === name);
    expect(of('productViews').map((s) => s.values)).toEqual([[A, 30, DATA_RETENTION.batchSize], [B, 30, DATA_RETENTION.batchSize]]);
    expect(of('contactNudges').map((s) => s.values)).toEqual([[A, 400, DATA_RETENTION.batchSize], [B, 400, DATA_RETENTION.batchSize]]);
    for (const { sql } of of('contactNudges')) expect(sql).toContain("status IN ('sent','skipped','failed','outcome_unknown')");
  });

  it('removes counted marketing sends after 30 days, per workspace (ie-a)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('sendGuardLedger', [2, 1]);
    expect(await runDataRetentionSweep()).toMatchObject({ sendGuardLedger: 3 });
    expect(h.statements.filter((s) => kind(s.sql) === 'sendGuardLedger').map((s) => s.values))
      .toEqual([[A, 30, DATA_RETENTION.batchSize], [B, 30, DATA_RETENTION.batchSize]]);
  });

  it('removes settled Instagram comment actions after 90 days, per workspace, never a queued one (igp-d)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('commentActions', [2, 1]);
    expect((await runDataRetentionSweep()).instagramCommentActions).toBe(3);
    const steps = h.statements.filter((s) => kind(s.sql) === 'commentActions');
    expect(steps.map((s) => s.values)).toEqual([[A, 90, DATA_RETENTION.batchSize], [B, 90, DATA_RETENTION.batchSize]]);
    for (const { sql } of steps) expect(sql).toContain("status <> 'queued'");
  });

  it('removes catch-up previews after 1 day and finished runs after 90, per workspace, never a queued or running one (v2.4-a)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('catchupRuns', [4, 0]);
    expect((await runDataRetentionSweep()).instagramCommentCatchupRuns).toBe(4);
    const steps = h.statements.filter((s) => kind(s.sql) === 'catchupRuns');
    expect(steps.map((s) => s.values)).toEqual([[A, 1, 90, DATA_RETENTION.batchSize], [B, 1, 90, DATA_RETENTION.batchSize]]);
    for (const { sql } of steps) {
      expect(sql).toContain("status IN ('preview','cancelled')");
      expect(sql).toContain("status IN ('done','failed')");
      expect(sql).not.toMatch(/queued|running/);
    }
  });

  it('removes Instagram account insights after 400 days, per workspace, under the tenant scope (v2.4-h)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('instagramInsights', [5, 0]);
    expect((await runDataRetentionSweep()).instagramInsights).toBe(5);
    const steps = h.statements.filter((s) => kind(s.sql) === 'instagramInsights');
    expect(steps.map((s) => s.values)).toEqual([[A, 400, DATA_RETENTION.batchSize], [B, 400, DATA_RETENTION.batchSize]]);
    for (const { sql } of steps) expect(sql).toMatch(/DELETE FROM instagram_insights_daily[\s\S]*day < current_date - \?::int/);
  });

  it('removes Mailchimp pushes after 90 days, per workspace, also one a dead job left working (v2.4-g)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('emailToolPushes', [3, 1]);
    expect((await runDataRetentionSweep()).emailToolPushes).toBe(4);
    const steps = h.statements.filter((s) => kind(s.sql) === 'emailToolPushes');
    expect(steps.map((s) => s.values)).toEqual([[A, 90, DATA_RETENTION.batchSize], [B, 90, DATA_RETENTION.batchSize]]);
    for (const { sql } of steps) {
      expect(sql).toMatch(/DELETE FROM email_tool_pushes[\s\S]*created_at < now\(\)/);
      expect(sql).not.toContain('working');
    }
  });

  it('removes voice call tokens after 30 days, per workspace, and replay receipts after 1 day without a workspace (ca1-b)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('voiceCallTokens', [2, 1]);
    h.results.set('voiceReceipts', [6]);
    expect(await runDataRetentionSweep()).toMatchObject({ voiceCallTokens: 3, voiceReceipts: 6 });
    const of = (k: string) => h.statements.filter((s) => kind(s.sql) === k);
    expect(of('voiceCallTokens').map((s) => s.values)).toEqual([[A, 30, DATA_RETENTION.batchSize], [B, 30, DATA_RETENTION.batchSize]]);
    expect(of('voiceReceipts').map((s) => s.values)).toEqual([[1, DATA_RETENTION.batchSize]]);
    // A receipt must outlive the time in which its request could be sent again: 120 s either way.
    expect(DATA_RETENTION.voiceReceiptDays * 86_400).toBeGreaterThan(2 * 120);
  });

  it('removes clicks on tracked chat links after 90 days, per workspace, with the switch off (v1.3-j)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('chatLinkClicks', [2, 1]);
    expect((await runDataRetentionSweep()).chatLinkClicks).toBe(3);
    expect(h.statements.filter((s) => kind(s.sql) === 'chatLinkClicks').map((s) => s.values))
      .toEqual([[A, 90, DATA_RETENTION.batchSize], [B, 90, DATA_RETENTION.batchSize]]);
    expect(h.statements.some((s) => s.sql.includes('chat_link_attributions'))).toBe(false);
  });

  it('clears the API request log by age, then by count, and old failed webhook payloads, with the switch off (v1.3-o)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.results.set('apiLog', [2, 1]);
    h.apiLogCutoff = [{ id: B, at: '2026-12-01 10:00:00.000001+00' }];
    h.results.set('apiLogCap', [5, 0]);
    h.results.set('failedPayloads', [3, 4]);
    expect(await runDataRetentionSweep()).toMatchObject({ apiRequestLogs: 8, webhookFailedPayloads: 7 });
    const values = (k: string) => h.statements.filter((s) => kind(s.sql) === k).map((s) => s.values);
    expect(values('apiLog')).toEqual([[A, 30, DATA_RETENTION.batchSize], [B, 30, DATA_RETENTION.batchSize]]);
    expect(values('apiLogCap')).toEqual([A, B].map((id) => [id, '2026-12-01 10:00:00.000001+00', B, DATA_RETENTION.batchSize]));
    expect(values('failedPayloads')).toEqual([[A, 7, DATA_RETENTION.batchSize], [B, 7, DATA_RETENTION.batchSize]]);
  });

  it('clears the IP address of audit rows after 180 days or once their person deleted the account, per workspace, and deletes no row (v1.4-o)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    h.deletedUsers = [{ id: B }];
    h.results.set('auditIps', [2, 1]);
    expect((await runDataRetentionSweep()).auditIps).toBe(3);
    const steps = h.statements.filter((s) => kind(s.sql) === 'auditIps');
    expect(steps.map((s) => s.values)).toEqual([[A, 180, [B], DATA_RETENTION.batchSize], [B, 180, [B], DATA_RETENTION.batchSize]]);
    expect(h.statements.some((s) => s.sql.includes('DELETE FROM audit_logs'))).toBe(false);
  });

  it('stops after the per-run batch cap', async () => {
    h.results.set('done', Array(DATA_RETENTION.maxBatches + 5).fill(DATA_RETENTION.batchSize));
    const result = await runDataRetentionSweep();
    expect(result.doneJobs).toBe(DATA_RETENTION.maxBatches * DATA_RETENTION.batchSize);
  });

  it('counts files of deleted messages, per workspace (v1.1-r)', async () => {
    h.accounts = [{ account_id: A }, { account_id: B }];
    revoked.sweep.mockClear().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    expect((await runDataRetentionSweep()).revokedMedia).toBe(3);
    expect(revoked.sweep.mock.calls).toEqual([[A], [B]]);
  });

  it('counts removed AI call data, and a failure in one workspace does not stop the next one (ca1-a)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.accounts = [{ account_id: A }, { account_id: B }];
    voice.sweep.mockClear().mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    expect((await runDataRetentionSweep()).voiceData).toBe(5);
    voice.sweep.mockClear().mockRejectedValueOnce(new Error('S3 down')).mockResolvedValueOnce(4);
    await expect(runDataRetentionSweep()).rejects.toMatchObject({ steps: ['voice_data'] });
    expect(voice.sweep.mock.calls).toEqual([[A], [B]]);
    errors.mockRestore();
  });

  it('counts deleted call recordings, and reports a failure there without stopping the other workspaces (v2.0-e)', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.accounts = [{ account_id: A }, { account_id: B }];
    recordings.sweep.mockClear().mockRejectedValueOnce(new Error('S3 down')).mockResolvedValueOnce(4);
    await runDataRetentionSweep().then((result) => expect(result.callRecordings).toBe(4), () => undefined);
    expect(recordings.sweep.mock.calls).toEqual([[A], [B]]);
    expect(errors).toHaveBeenCalledWith('[data-retention] step failed', expect.objectContaining({ step: 'call_recordings' }));
    errors.mockRestore();
  });
});
