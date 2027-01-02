// Bounded retention for queue and webhook rows (audit finding 39). Once an hour the
// worker queues one data.retention_sweep job (no tenant), which deletes in short batches:
//   - done jobs older than 30 days and failed jobs older than 90 days (jobs_finished_updated_idx);
//   - processed webhook receipts older than 7 days (webhook_receipts_processed_idx); a processed
//     WhatsApp receipt already holds only ids and types (processedWebhookShell); unprocessed
//     receipts are never touched;
//   - done jobs of the recurring schedulers (SCHEDULE_JOB_TYPES: one row per workspace
//     every 30 s or so) after 2 days instead of 30;
//   - per workspace (worker role under withTenant, so RLS scopes each delete), realtime
//     outbox_events older than 7 days (outbox_cursor_idx); clients only read recent ones;
//     send records (outbound_intents) in a final state ('accepted', 'failed') older than
//     30 days, never 'pending', 'dispatching' or 'unknown' (uncertain sends wait for review);
//     event feed rows (domain_events) older than 400 days (domain_events_occurred_idx);
//   - Khaga Support (plan §3, §8), per workspace: unsent page notes and draft files older than
//     30 days or whose author is no longer a member, and sent files 12 months after their ticket
//     closed (objects deleted first, then rows); inbound support link receipts after 30 days;
//   - website chat (v1.2-w2), per workspace: visitors and sessions that never chatted (no contact) and
//     were last seen more than 30 days ago; a visitor's sessions cascade with it;
//   - bulk contact updates of the public API (v3.2-e), per workspace: one still open after 24 hours fails and loses its
//     contact data; every row goes after 7 days;
//   - files uploaded through the public API (v3.2-e), per workspace: uploads that did not finish within a day, and deleted
//     files whose object is still stored (src/lib/api/v1/media.ts); a finished file never goes by itself;
//   - website pop-up codes (v2.2-f), per workspace: never claimed and expired more than 30 days ago;
//   - call recordings (v2.0-e), per workspace: past the workspace's own retention or without their call (objects
//     deleted first, then rows); unfinished ones are finished from what was uploaded (src/lib/calls/recordings.ts);
//   - incoming webhook links (v1.2-d), per workspace: receipts older than 30 days; the mapped values of one still
//     waiting (a send that needs review) are cleared after 7 days;
//   - Instagram comment moderation actions (igp-d), per workspace: settled ones (never 'queued') older than 90 days;
//   - clicks on tracked chat links (v1.3-j), per workspace: older than 90 days (the chats they brought are kept);
//   - API request log (v1.3-o), per workspace: rows older than 30 days, then all but the newest 100,000;
//     stored failed webhook payloads older than 7 days;
//   - files of messages the customer deleted (v1.1-r, WHATSAPP_MESSAGE_DELETE_ENABLED on), per workspace, that their own
//     job did not remove (src/lib/whatsapp/message-revoke.ts);
//   - shop product views (v1.4-b), per workspace: older than 30 days; contact nudges older than 400 days (never 'pending');
//   - counted marketing sends (ie-a, send_guard_ledger), per workspace: older than 30 days (the limit looks back 7);
//   - the log of what was sent to a CRM (v2.1-d), per workspace: older than 90 days, never 'unknown' (it waits for review);
//   - web form drafts (v2.4-f), per workspace: open drafts past their expiry (a linked one that had its reminder only has
//     its answers cleared, keeping the one-reminder history); finished ones with no contact after the workspace's own
//     setting (accounts.web_form_answer_retention_days, 180 by default); ones with a contact stay until the form or contact goes;
//   - Instagram account insights (v2.4-h), per workspace: daily rows older than 400 days;
//   - the IP address on audit rows (v1.4-o), per workspace: cleared after 180 days, or at the next run once the
//     person has deleted their account; the row itself stays;
//   - runs of the product sync (backlog 333), per workspace: finished ones older than 14 days;
//   - Meta's WhatsApp figures per number, and the days read (backlog 321), per workspace: older than 25 months;
//   - when members were online, away or busy (backlog 315), per workspace: lines that ended more than 400 days ago, also
//     those left open by somebody who has not been here since;
//   - when campaigns were paused, went on or were cancelled (backlog 312), per workspace: older than 400 days;
//   - status page (v1.4-n), no workspace: subscribers who never confirmed after 7 days; email send records after 90 days;
//   - on the auth role (the only one with those grants): expired sign-in sessions (their
//     refresh tokens cascade) and request rate-limit rows past their window.
//   - files of Instagram posts (v3.3-d), per workspace, whatever IG_PUBLISHING_ENABLED says: uploads no post used within a day and
//     files of posts finished 30 days ago (src/lib/instagram/post-media.ts); the posts themselves stay;
// Pending and running jobs are never deleted. A job's dedupe key is freed with its row;
// every handler re-checks its own state rows, so a re-queued key is not a re-send.

import { CAMPAIGN_HISTORY_DAYS } from '@/lib/analytics/report-switches';
import { NUMBER_COST_KEEP_MONTHS, whatsappSpendReportEnabled } from '@/lib/analytics/spend-config';
import { FAILED_PAYLOAD_DAYS } from '@/lib/api/logs-config';
import { CLICK_RETENTION_DAYS } from '@/lib/chat-links/config';
import { KNOWN_DEVICE_RETENTION_DAYS } from '@/lib/auth/device-alerts-config';
import { getAuthPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { sweepFallbacks } from '@/lib/fallback/settle';
import { settleAbandonedSms } from '@/lib/sms/send';
import { deleteSupportObjects } from '@/lib/support/objects';
import { WEB_POPUP_CODE_KEEP_DAYS, WEBCHAT_ORPHAN_DAYS } from '@/lib/webchat/config';
import { sweepWebchatOrphans } from '@/lib/webchat/ingest';
import { sweepPopupCodes } from '@/lib/webchat/popup-codes';

export const DATA_RETENTION_JOB = 'data.retention_sweep';
export const DATA_RETENTION = {
  doneJobDays: 30,
  failedJobDays: 90,
  webhookReceiptDays: 7,
  outboxEventDays: 7,
  scheduleJobDays: 2,
  outboundIntentDays: 30,
  domainEventDays: 400,
  supportDraftDays: 30,
  supportClosedFileMonths: 12,
  supportReceiptDays: 30,
  supportFileBatch: 500,
  webchatOrphanDays: WEBCHAT_ORPHAN_DAYS,
  webPopupCodeDays: WEB_POPUP_CODE_KEEP_DAYS,
  incomingHookReceiptDays: 30,
  incomingHookFieldDays: 7,
  instagramCommentActionDays: 90,
  /** v2.4-a: comment catch-up runs; a preview or cancelled run after 1 day, a finished one after 90 (queued or running: never). */
  instagramCatchupPreviewDays: 1,
  instagramCatchupRunDays: 90,
  chatLinkClickDays: CLICK_RETENTION_DAYS,
  apiRequestLogDays: 30,
  apiRequestLogMaxRows: 100_000,
  webhookFailedPayloadDays: FAILED_PAYLOAD_DAYS,
  auditIpDays: 180,
  productViewDays: 30,
  contactNudgeDays: 400,
  sendGuardLedgerDays: 30,
  statusUnconfirmedDays: 7,
  statusDeliveryDays: 90,
  automationHealthRunDays: 90,
  crmSyncLogDays: 90,
  /** v2.4-e2: link page click day counts. */
  linkPageClickDays: 400,
  instagramInsightsDays: 400,
  /** v2.4-g: the Mailchimp push log (ids and codes only), also a row a dead job left working (no job lasts 90 days). */
  emailToolPushDays: 90,
  // Backlog 276: what never reached CleverTap (also while it is switched off) and the values of a webhook call; then its receipts.
  clevertapWaitingDays: 7, clevertapReceiptDays: 30,
  /** v2.3-a: SMS rows (some hold the text); one whose outcome is still unclear (an open send record) stays. Longer than the 90 days DLT counts as unused. */
  smsMessageDays: 400,
  /** v2.3-d: a backup that was ready for a WhatsApp message nobody reported on. Ended ones (ids and codes) stay as long as the SMS rows. */
  armedFallbackDays: 30,
  /** v3.2-e: a bulk contact update still open after this long fails; its row (counts, row numbers and codes) goes after 7 days. */
  apiContactJobOpenHours: 24,
  apiContactJobDays: 7,
  /** Backlog 290: confirmations of prepared sends, counted from their end (10 minutes after the preview); a used one answers a repeat as long as the request log. */
  apiSendConfirmationDays: 1,
  apiSendConfirmationUsedDays: 30,
  /** Backlog 333: finished runs of the product sync (imports by hand stay). */
  productSyncRunDays: 14,
  /** Backlog 321: Meta's figures per number and the days read. The figures by country stay. */
  numberCostMonths: NUMBER_COST_KEEP_MONTHS,
  /** Backlog 315: when members were online, away or busy. */
  presenceSpanDays: 400,
  /** Backlog 312: the pause history of campaigns. */
  campaignStateDays: CAMPAIGN_HISTORY_DAYS,
  batchSize: 5000,
  maxBatches: 20,
  // The API request log grows with the callers' traffic: its sweep must always catch up, so this is only a safety stop.
  apiRequestLogMaxBatches: 1000,
} as const;

/** Recurring per-workspace scheduler jobs: their done rows are kept DATA_RETENTION.scheduleJobDays. */
export const SCHEDULE_JOB_TYPES = [
  'automation.schedule', 'flow.sweep', 'inbox.notification_push', 'inbox.notification_digest', 'inbox.sla_check',
  'inbox.auto_resolve', 'inbox.reminders_due', 'inbox.scheduled_replies_due', 'sequences.due',
  'payments.reconcile_sweep', 'analytics.report_schedules', 'whatsapp.health_sync', 'whatsapp.template_sync',
  'whatsapp.message_cost_sync', 'whatsapp.calls_sweep', 'whatsapp.phone_app_inactivity', DATA_RETENTION_JOB,
  'automations.failure_summary',
  'automations.health_scan',
  'instagram.posts_due',
  'tasks.reminders_due',
  'deals.closing_reminders',
  'commerce.winback_scan',
  'commerce.product_pairs', 'commerce.product_pick_scan',
  'commerce.link_page_grid',
  'tickets.due_sweep',
  'analytics.reply_open_times',
  'api_keys.expiry_reminders',
];

const SCHEDULE_INTERVAL_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let lastSchedule = Number.NEGATIVE_INFINITY;

/** Queues at most one sweep per clock hour. Returns how many were queued (0 or 1). */
export async function scheduleDataRetention(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  const hour = new Date(Math.floor(now / 3_600_000) * 3_600_000).toISOString();
  return getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,payload,dedupe_key,max_attempts)
    VALUES(${DATA_RETENTION_JOB},'{}'::jsonb,${`data-retention:${hour}`},2) ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** Test hook. */
export function resetDataRetentionScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

/** Runs `step` until it removes less than a full batch or the per-run cap is reached. */
async function inBatches(step: () => Promise<number>, batchSize: number = DATA_RETENTION.batchSize,
  maxBatches: number = DATA_RETENTION.maxBatches): Promise<number> {
  let removed = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = await step();
    removed += n;
    if (n < batchSize) break;
  }
  return removed;
}

export interface RetentionResult {
  doneJobs: number; scheduleJobs: number; failedJobs: number; webhookReceipts: number; outboxEvents: number;
  outboundIntents: number; domainEvents: number; supportFiles: number; supportDrafts: number; supportReceipts: number;
  authSessions: number; rateLimits: number; webchatOrphans: number; webPopupCodes: number; callRecordings: number; revokedMedia: number;
  incomingHookReceipts: number; instagramCommentActions: number; instagramCommentCatchupRuns: number;
  apiRequestLogs: number; webhookFailedPayloads: number; auditIps: number; chatLinkClicks: number;
  productViews: number; contactNudges: number; sendGuardLedger: number; automationHealthRuns: number; webFormDrafts: number; linkPageClicks: number;
  instagramInsights: number; emailToolPushes: number; clevertapRows: number; apiContactJobs: number; apiSendConfirmations: number; apiUploads: number; instagramPostFiles: number; smsMessages: number; productSyncRuns: number; numberCosts: number; presenceSpans: number; campaignStates: number; messageFallbacks: number;
}

/** A clean-up step that failed: its name and the PostgreSQL error code only (never row content). */
export class RetentionStepsFailedError extends Error {
  constructor(readonly steps: string[]) { super(`Data retention steps failed: ${steps.join(', ')}`); this.name = 'RetentionStepsFailedError'; }
}

/**
 * Runs one clean-up step; a failure is logged with the step's name and error code and does not
 * stop the other steps. The sweep throws at the end if any step failed, so the job still fails.
 */
async function step(name: string, failed: string[], work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (error) {
    const code = (error as { code?: unknown; meta?: { code?: unknown } })?.meta?.code ?? (error as { code?: unknown })?.code;
    console.error('[data-retention] step failed', { step: name, category: error instanceof Error ? error.name : 'Error',
      code: typeof code === 'string' ? code.slice(0, 16) : null });
    failed.push(name);
    return 0;
  }
}

/** The data.retention_sweep job. Returns rows removed (counts only are logged). */
export async function runDataRetentionSweep(): Promise<RetentionResult> {
  const db = getWorkerPrisma();
  const { batchSize } = DATA_RETENTION;
  const failed: string[] = [];
  const scheduleJobs = await step('schedule_jobs', failed, () => inBatches(() => db.$executeRaw`DELETE FROM jobs WHERE id IN (
    SELECT id FROM jobs WHERE status='done' AND type = ANY(${SCHEDULE_JOB_TYPES}::text[])
      AND updated_at < now() - make_interval(days => ${DATA_RETENTION.scheduleJobDays}::int) LIMIT ${batchSize})`));
  const doneJobs = await step('done_jobs', failed, () => inBatches(() => db.$executeRaw`DELETE FROM jobs WHERE id IN (
    SELECT id FROM jobs WHERE status='done' AND updated_at < now() - make_interval(days => ${DATA_RETENTION.doneJobDays}::int) LIMIT ${batchSize})`));
  const failedJobs = await step('failed_jobs', failed, () => inBatches(() => db.$executeRaw`DELETE FROM jobs WHERE id IN (
    SELECT id FROM jobs WHERE status='failed' AND updated_at < now() - make_interval(days => ${DATA_RETENTION.failedJobDays}::int) LIMIT ${batchSize})`));
  const webhookReceipts = await step('webhook_receipts', failed, () => inBatches(() => db.$executeRaw`DELETE FROM webhook_receipts WHERE id IN (
    SELECT id FROM webhook_receipts WHERE status='processed' AND created_at < now() - make_interval(days => ${DATA_RETENTION.webhookReceiptDays}::int) LIMIT ${batchSize})`));
  let outboxEvents = 0;
  let outboundIntents = 0;
  let domainEvents = 0;
  let supportFiles = 0;
  let supportDrafts = 0;
  let webchatOrphans = 0;
  let webPopupCodes = 0;
  let callRecordings = 0;
  let revokedMedia = 0;
  let incomingHookReceipts = 0;
  let instagramCommentActions = 0;
  let instagramCommentCatchupRuns = 0;
  let apiRequestLogs = 0;
  let webhookFailedPayloads = 0;
  let auditIps = 0;
  let chatLinkClicks = 0;
  let productViews = 0;
  let contactNudges = 0;
  let sendGuardLedger = 0;
  let automationHealthRuns = 0;
  let crmSyncLog = 0;
  let webFormDrafts = 0;
  let linkPageClicks = 0;
  let instagramInsights = 0;
  let emailToolPushes = 0;
  let clevertapRows = 0;
  let smsMessages = 0;
  let messageFallbacks = 0;
  let apiContactJobs = 0;
  let apiSendConfirmations = 0;
  let apiUploads = 0;
  let productSyncRuns = 0;
  let numberCosts = 0;
  let presenceSpans = 0;
  let campaignStates = 0;
  let instagramPostFiles = 0;
  // Only the auth role reads identities. Older deletions need no look-up: every address from then is past its 180 days.
  let deletedUsers: string[] = [];
  await step('deleted_users', failed, async () => {
    deletedUsers = (await getAuthPrisma().$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM auth_users
      WHERE deleted_at > now() - make_interval(days => ${DATA_RETENTION.auditIpDays + 1}::int)`).map((row) => row.id);
    return 0;
  });
  const accounts = await db.$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM crm_accounts_for_retention()`;
  for (const { account_id: accountId } of accounts) {
    if (!UUID.test(accountId)) continue;
    const scope = { accountId, role: 'owner' } as const;
    outboxEvents += await step('outbox_events', failed, () => inBatches(() => withTenant(scope, async (tx) => {
      // The shop's live-view counters (aggregate page hits per minute, no visitor data) are kept for two hours.
      await tx.$executeRaw`DELETE FROM shop_live_hits WHERE account_id=${accountId}::uuid AND minute < now() - interval '2 hours'`;
      // v1.1-f: who-is-in-this-chat beats are ignored after 20 s and removed after 10 minutes.
      await tx.$executeRaw`DELETE FROM conversation_presence WHERE account_id=${accountId}::uuid AND last_seen_at < now() - interval '10 minutes'`;
      return tx.$executeRaw`DELETE FROM outbox_events WHERE id IN (
        SELECT id FROM outbox_events WHERE account_id=${accountId}::uuid
          AND created_at < now() - make_interval(days => ${DATA_RETENTION.outboxEventDays}::int) LIMIT ${batchSize})`;
    }, db)));
    // Final states only: 'dispatching' and 'unknown' are uncertain sends that wait for a person.
    outboundIntents += await step('outbound_intents', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM outbound_intents WHERE id IN (
      SELECT id FROM outbound_intents WHERE account_id=${accountId}::uuid AND status IN ('accepted','failed')
        AND updated_at < now() - make_interval(days => ${DATA_RETENTION.outboundIntentDays}::int) LIMIT ${batchSize})`, db)));
    domainEvents += await step('domain_events', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM domain_events WHERE id IN (
      SELECT id FROM domain_events WHERE account_id=${accountId}::uuid
        AND occurred_at < now() - make_interval(days => ${DATA_RETENTION.domainEventDays}::int) LIMIT ${batchSize})`, db)));
    supportFiles += await step('support_files', failed, () => sweepSupportFiles(accountId));
    supportDrafts += await step('support_drafts', failed, () => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM support_drafts d
      WHERE d.account_id=${accountId}::uuid AND (d.created_at < now() - make_interval(days => ${DATA_RETENTION.supportDraftDays}::int)
        OR NOT EXISTS (SELECT 1 FROM account_memberships m WHERE m.account_id=d.account_id AND m.user_id=d.user_id))`, db));
    webchatOrphans += await step('webchat_orphans', failed, () => inBatches(() => withTenant(scope,
      (tx) => sweepWebchatOrphans(tx, accountId, DATA_RETENTION.webchatOrphanDays, batchSize), db)));
    // v2.2-f: website pop-up codes nobody claimed; claimed ones stay (a used code counts as used).
    webPopupCodes += await step('web_popup_codes', failed, () => inBatches(() => withTenant(scope,
      (tx) => sweepPopupCodes(tx, accountId, DATA_RETENTION.webPopupCodeDays, batchSize), db)));
    callRecordings += await step('call_recordings', failed, async () => (await import('@/lib/calls/recordings')).sweepCallRecordings(accountId));
    revokedMedia += await step('revoked_media', failed, async () => (await import('@/lib/whatsapp/message-revoke')).sweepRevokedMedia(accountId));
    incomingHookReceipts += await step('incoming_hook_receipts', failed, () => inBatches(() => withTenant(scope, async (tx) => {
      await tx.$executeRaw`UPDATE incoming_hook_receipts SET fields=NULL WHERE account_id=${accountId}::uuid AND fields IS NOT NULL
        AND received_at < now() - make_interval(days => ${DATA_RETENTION.incomingHookFieldDays}::int)`;
      // A receipt whose send is still open under Needs review stays (its values are gone), so the log explains that item.
      return tx.$executeRaw`DELETE FROM incoming_hook_receipts WHERE id IN (
        SELECT r.id FROM incoming_hook_receipts r WHERE r.account_id=${accountId}::uuid
          AND r.received_at < now() - make_interval(days => ${DATA_RETENTION.incomingHookReceiptDays}::int)
          AND NOT (r.status='needs_review' AND EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=r.account_id
            AND i.idempotency_key = r.account_id::text || ':hook:' || r.id::text AND i.status IN ('dispatching','unknown')))
        LIMIT ${batchSize})`;
    }, db)));
    instagramCommentActions += await step('instagram_comment_actions', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM instagram_comment_actions WHERE id IN (
      SELECT id FROM instagram_comment_actions WHERE account_id=${accountId}::uuid AND status <> 'queued'
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.instagramCommentActionDays}::int) LIMIT ${batchSize})`, db)));
    // The comments a run recorded keep their rows; ON DELETE SET NULL clears their catchup_run_id.
    instagramCommentCatchupRuns += await step('instagram_comment_catchup_runs', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM instagram_comment_catchup_runs WHERE id IN (
      SELECT id FROM instagram_comment_catchup_runs WHERE account_id=${accountId}::uuid AND (
        (status IN ('preview','cancelled') AND created_at < now() - make_interval(days => ${DATA_RETENTION.instagramCatchupPreviewDays}::int))
        OR (status IN ('done','failed') AND created_at < now() - make_interval(days => ${DATA_RETENTION.instagramCatchupRunDays}::int)))
      LIMIT ${batchSize})`, db)));
    chatLinkClicks += await step('chat_link_clicks', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM chat_link_clicks WHERE id IN (
      SELECT id FROM chat_link_clicks WHERE account_id=${accountId}::uuid
        AND clicked_at < now() - make_interval(days => ${DATA_RETENTION.chatLinkClickDays}::int) LIMIT ${batchSize})`, db)));
    apiRequestLogs += await step('api_request_log', failed, () => sweepApiRequestLog(accountId));
    webhookFailedPayloads += await step('webhook_failed_payloads', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM webhook_failed_payloads WHERE id IN (
      SELECT id FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.webhookFailedPayloadDays}::int) LIMIT ${batchSize})`, db)));
    auditIps += await step('audit_ips', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`UPDATE audit_logs SET ip=NULL WHERE id IN (
      SELECT id FROM audit_logs WHERE account_id=${accountId}::uuid AND ip IS NOT NULL
        AND (created_at < now() - make_interval(days => ${DATA_RETENTION.auditIpDays}::int) OR user_id = ANY(${deletedUsers}::uuid[])) LIMIT ${batchSize})`, db)));
    productViews += await step('shop_product_views', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM shop_product_views WHERE id IN (
      SELECT id FROM shop_product_views WHERE account_id=${accountId}::uuid
        AND viewed_at < now() - make_interval(days => ${DATA_RETENTION.productViewDays}::int) LIMIT ${batchSize})`, db)));
    contactNudges += await step('contact_nudges', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM contact_nudges WHERE id IN (
      SELECT id FROM contact_nudges WHERE account_id=${accountId}::uuid AND status IN ('sent','skipped','failed','outcome_unknown')
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.contactNudgeDays}::int) LIMIT ${batchSize})`, db)));
    sendGuardLedger += await step('send_guard_ledger', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM send_guard_ledger WHERE id IN (
      SELECT id FROM send_guard_ledger WHERE account_id=${accountId}::uuid
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.sendGuardLedgerDays}::int) LIMIT ${batchSize})`, db)));
    automationHealthRuns += await step('automation_health_runs', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM automation_health_runs WHERE id IN (
      SELECT id FROM automation_health_runs WHERE account_id=${accountId}::uuid
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.automationHealthRunDays}::int) LIMIT ${batchSize})`, db)));
    crmSyncLog += await step('crm_sync_log', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM crm_sync_log WHERE id IN (
      SELECT id FROM crm_sync_log WHERE account_id=${accountId}::uuid AND status <> 'unknown'
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.crmSyncLogDays}::int) LIMIT ${batchSize})`, db)));
    // An expired linked draft that had its reminder is kept with its answers cleared: the row is the contact's
    // "one reminder per contact and form" history (drafts.ts openDraft restarts on it), so it is never deleted here.
    // Finished answers with no contact go after the workspace's own setting, whatever WEB_FORMS_ENABLED says; one with a
    // contact never matches. Were the setting not readable, the comparison is NULL and nothing is deleted.
    webFormDrafts += await step('web_form_drafts', failed, () => inBatches(() => withTenant(scope, async (tx) => await tx.$executeRaw`DELETE FROM web_form_drafts WHERE id IN (
      SELECT id FROM web_form_drafts WHERE account_id=${accountId}::uuid AND status='open' AND expires_at < now()
        AND (contact_id IS NULL OR reminder_status IS NULL) LIMIT ${batchSize})`
      + await tx.$executeRaw`UPDATE web_form_drafts SET answers='{}'::jsonb, step=0 WHERE id IN (
      SELECT id FROM web_form_drafts WHERE account_id=${accountId}::uuid AND status='open' AND expires_at < now()
        AND contact_id IS NOT NULL AND reminder_status IS NOT NULL AND (answers <> '{}'::jsonb OR step <> 0) LIMIT ${batchSize})`
      + await tx.$executeRaw`DELETE FROM web_form_drafts WHERE id IN (
      SELECT id FROM web_form_drafts WHERE account_id=${accountId}::uuid AND status='finished' AND contact_id IS NULL
        AND finished_at < now() - make_interval(days => (SELECT web_form_answer_retention_days FROM accounts WHERE id=${accountId}::uuid)) LIMIT ${batchSize})`, db)));
    linkPageClicks += await step('shop_link_page_clicks', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM shop_link_page_clicks
      WHERE (account_id, day, target_key) IN (SELECT account_id, day, target_key FROM shop_link_page_clicks WHERE account_id=${accountId}::uuid
        AND day < (now() AT TIME ZONE 'UTC')::date - ${DATA_RETENTION.linkPageClickDays}::int LIMIT ${batchSize})`, db)));
    instagramInsights += await step('instagram_insights_daily', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM instagram_insights_daily WHERE id IN (
      SELECT id FROM instagram_insights_daily WHERE account_id=${accountId}::uuid
        AND day < current_date - ${DATA_RETENTION.instagramInsightsDays}::int LIMIT ${batchSize})`, db)));
    emailToolPushes += await step('email_tool_pushes', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM email_tool_pushes WHERE id IN (
      SELECT id FROM email_tool_pushes WHERE account_id=${accountId}::uuid
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.emailToolPushDays}::int) LIMIT ${batchSize})`, db)));
    clevertapRows += await step('clevertap', failed, () => inBatches(() => withTenant(scope, async (tx) => {
      await tx.$executeRaw`UPDATE clevertap_receipts SET fields=NULL WHERE account_id=${accountId}::uuid AND fields IS NOT NULL
        AND received_at < now() - make_interval(days => ${DATA_RETENTION.clevertapWaitingDays}::int)`;
      return await tx.$executeRaw`DELETE FROM clevertap_outbox WHERE id IN (SELECT id FROM clevertap_outbox WHERE account_id=${accountId}::uuid
          AND occurred_at < now() - make_interval(days => ${DATA_RETENTION.clevertapWaitingDays}::int) LIMIT ${batchSize})`
        + await tx.$executeRaw`DELETE FROM clevertap_receipts WHERE id IN (SELECT id FROM clevertap_receipts WHERE account_id=${accountId}::uuid
          AND received_at < now() - make_interval(days => ${DATA_RETENTION.clevertapReceiptDays}::int) LIMIT ${batchSize})`;
    }, db)));
    // v2.3-a: removes nothing: settles SMS rows whose job is failed or gone, before the rows below are judged by their state.
    await step('sms_abandoned', failed, () => settleAbandonedSms(accountId));
    // v2.3-d: the same for backups (never sends), then the old ones. One that is still open is never deleted.
    await step('fallbacks_abandoned', failed, () => sweepFallbacks(accountId));
    messageFallbacks += await step('message_fallbacks', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM message_fallbacks WHERE id IN (
      SELECT id FROM message_fallbacks WHERE account_id=${accountId}::uuid
        AND ((state='armed' AND created_at < now() - make_interval(days => ${DATA_RETENTION.armedFallbackDays}::int))
          OR (state IN ('done','stopped') AND created_at < now() - make_interval(days => ${DATA_RETENTION.smsMessageDays}::int))) LIMIT ${batchSize})`, db)));
    smsMessages += await step('sms_messages', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM sms_messages WHERE id IN (
      SELECT m.id FROM sms_messages m WHERE m.account_id=${accountId}::uuid
        -- A buyer's code (v2.3-c) keeps its row while its send record is open: that row is what keeps it out of Needs review.
        AND ((m.status NOT IN ('queued','unclear') AND m.source<>'shop_code') OR NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=m.account_id
          AND i.idempotency_key=m.account_id::text || ':' || m.intent_key AND i.status IN ('dispatching','unknown')))
        AND m.created_at < now() - make_interval(days => ${DATA_RETENTION.smsMessageDays}::int) LIMIT ${batchSize})`, db)));
    apiSendConfirmations += await step('api_send_confirmations', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM api_send_confirmations WHERE id IN (
      SELECT id FROM api_send_confirmations WHERE account_id=${accountId}::uuid
        AND expires_at < now() - make_interval(days => ${DATA_RETENTION.apiSendConfirmationDays}::int)
        AND (used_at IS NULL OR expires_at < now() - make_interval(days => ${DATA_RETENTION.apiSendConfirmationUsedDays}::int)) LIMIT ${batchSize})`, db)));
    apiContactJobs += await step('api_contact_jobs', failed, () => inBatches(() => withTenant(scope, async (tx) => {
      await tx.$executeRaw`UPDATE api_contact_jobs SET status='failed', items=NULL, finished_at=now()
        WHERE account_id=${accountId}::uuid AND items IS NOT NULL
          AND created_at < now() - make_interval(hours => ${DATA_RETENTION.apiContactJobOpenHours}::int)`;
      return tx.$executeRaw`DELETE FROM api_contact_jobs WHERE id IN (
        SELECT id FROM api_contact_jobs WHERE account_id=${accountId}::uuid
          AND created_at < now() - make_interval(days => ${DATA_RETENTION.apiContactJobDays}::int) LIMIT ${batchSize})`;
    }, db)));
    apiUploads += await step('api_uploads', failed, async () => (await import('@/lib/api/v1/media')).sweepUnfinishedUploads(accountId));
    productSyncRuns += await step('product_sync_runs', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM shop_platform_imports WHERE id IN (
      SELECT id FROM shop_platform_imports WHERE account_id=${accountId}::uuid AND trigger='automatic' AND status IN ('done','failed','canceled')
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.productSyncRunDays}::int) LIMIT ${batchSize})`, db)));
    // Backlog 321: a workspace without any connected number has no daily cost sync, so its stored days are looked at here.
    if (whatsappSpendReportEnabled()) await step('spend_days', failed, async () => { await (await import('@/lib/whatsapp/spend-sync')).keepUnconnectedDays(accountId); return 0; });
    numberCosts += await step('number_costs', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM whatsapp_number_costs WHERE ctid IN (
      SELECT ctid FROM whatsapp_number_costs WHERE account_id=${accountId}::uuid
        AND day < (now() - make_interval(months => ${DATA_RETENTION.numberCostMonths}::int))::date LIMIT ${batchSize})`, db)));
    numberCosts += await step('cost_reads', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM whatsapp_cost_reads WHERE ctid IN (
      SELECT ctid FROM whatsapp_cost_reads WHERE account_id=${accountId}::uuid
        AND day < (now() - make_interval(months => ${DATA_RETENTION.numberCostMonths}::int))::date LIMIT ${batchSize})`, db)));
    // One index probe per member (by person and start), not a read of the whole history. A line still open ended at the
    // member's last report, once that is so old: somebody who never came back.
    presenceSpans += await step('presence_spans', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM member_presence_spans WHERE id IN (
      SELECT o.id FROM account_memberships m LEFT JOIN member_presence p ON p.account_id=m.account_id AND p.user_id=m.user_id
        CROSS JOIN LATERAL (SELECT s.id FROM member_presence_spans s WHERE s.account_id=m.account_id AND s.user_id=m.user_id
          AND s.started_at < now() - make_interval(days => ${DATA_RETENTION.presenceSpanDays}::int)
          AND COALESCE(s.ended_at, p.last_seen_at, s.started_at) < now() - make_interval(days => ${DATA_RETENTION.presenceSpanDays}::int)) o
      WHERE m.account_id=${accountId}::uuid LIMIT ${batchSize})`, db)));
    campaignStates += await step('campaign_states', failed, () => inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM broadcast_state_events WHERE id IN (
      SELECT id FROM broadcast_state_events WHERE account_id=${accountId}::uuid
        AND created_at < now() - make_interval(days => ${DATA_RETENTION.campaignStateDays}::int) LIMIT ${batchSize})`, db)));
    instagramPostFiles += await step('instagram_post_files', failed, async () => (await import('@/lib/instagram/post-media')).sweepPostMedia(accountId));
  }
  const supportReceipts = await step('support_receipts', failed, () => inBatches(() => db.$executeRaw`DELETE FROM support_link_receipts
    WHERE event_id IN (SELECT event_id FROM support_link_receipts
      WHERE received_at < now() - make_interval(days => ${DATA_RETENTION.supportReceiptDays}::int) LIMIT ${batchSize})`));
  // v1.4-n: whatever the switch says, so turning the status page off never keeps addresses longer.
  const statusSubscribers = await step('status_subscribers', failed, () => inBatches(() => db.$executeRaw`DELETE FROM status_subscribers WHERE id IN (
    SELECT id FROM status_subscribers WHERE confirmed_at IS NULL
      AND confirm_requested_at < now() - make_interval(days => ${DATA_RETENTION.statusUnconfirmedDays}::int) LIMIT ${batchSize})`));
  const statusDeliveries = await step('status_deliveries', failed, () => inBatches(() => db.$executeRaw`DELETE FROM status_deliveries
    WHERE (update_id, subscriber_id) IN (SELECT update_id, subscriber_id FROM status_deliveries
      WHERE created_at < now() - make_interval(days => ${DATA_RETENTION.statusDeliveryDays}::int) LIMIT ${batchSize})`));
  // Identity tables: the auth role. A session past expires_at can never be used or refreshed again.
  const authSessions = await step('auth_sessions', failed, () => inBatches(() => getAuthPrisma().$executeRaw`DELETE FROM auth_sessions WHERE id IN (
    SELECT id FROM auth_sessions WHERE expires_at < now() LIMIT ${batchSize})`));
  // Login and request limit rows past their window (a new request starts a fresh window anyway). One in use is skipped: a try holds several at once
  // (takeAuthRateLimits), so waiting for it here could stop both.
  const rateLimits = await step('rate_limits', failed, () => inBatches(() => getAuthPrisma().$executeRaw`DELETE FROM auth_rate_limits WHERE key IN (
    SELECT key FROM auth_rate_limits WHERE reset_at < now() LIMIT ${batchSize} FOR UPDATE SKIP LOCKED)`));
  // v1.4-p: browsers not seen for 180 days count as new again. Sessions live 7 days, so none points at one.
  const knownDevices = await step('auth_known_devices', failed, () => inBatches(() => getAuthPrisma().$executeRaw`DELETE FROM auth_known_devices WHERE id IN (
    SELECT id FROM auth_known_devices WHERE last_seen_at < now() - make_interval(days => ${KNOWN_DEVICE_RETENTION_DAYS}::int) LIMIT ${batchSize})`));
  // v1.4-q: emailed sign-in codes, a day after they stopped working.
  const mfaChallenges = await step('auth_mfa_challenges', failed, () => inBatches(() => getAuthPrisma().$executeRaw`DELETE FROM auth_mfa_challenges WHERE id IN (
    SELECT id FROM auth_mfa_challenges WHERE expires_at < now() - interval '1 day' LIMIT ${batchSize})`));
  const result = { doneJobs, scheduleJobs, failedJobs, webhookReceipts, outboxEvents, outboundIntents, domainEvents,
    supportFiles, supportDrafts, supportReceipts, authSessions, rateLimits, webchatOrphans, webPopupCodes, callRecordings, revokedMedia, incomingHookReceipts, instagramCommentActions, instagramCommentCatchupRuns,
    apiRequestLogs, webhookFailedPayloads, auditIps, chatLinkClicks, productViews, contactNudges, sendGuardLedger, automationHealthRuns, crmSyncLog, webFormDrafts, linkPageClicks, instagramInsights, emailToolPushes, clevertapRows, apiContactJobs, apiSendConfirmations, apiUploads, instagramPostFiles, campaignStates, smsMessages, productSyncRuns, numberCosts, presenceSpans, messageFallbacks, knownDevices, mfaChallenges, statusSubscribers, statusDeliveries };
  console.info('[data-retention] sweep', JSON.stringify(result));
  if (failed.length) throw new RetentionStepsFailedError([...new Set(failed)]);
  return result;
}

/** One workspace's API request log (v1.3-o): rows past 30 days, then everything older than its newest `maxRows`. */
export async function sweepApiRequestLog(accountId: string, maxRows: number = DATA_RETENTION.apiRequestLogMaxRows,
  batchSize: number = DATA_RETENTION.batchSize): Promise<number> {
  const db = getWorkerPrisma();
  const scope = { accountId, role: 'owner' } as const;
  const { apiRequestLogMaxBatches } = DATA_RETENTION;
  const old = await inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM api_request_log WHERE id IN (
    SELECT id FROM api_request_log WHERE account_id=${accountId}::uuid
      AND created_at < now() - make_interval(days => ${DATA_RETENTION.apiRequestLogDays}::int) LIMIT ${batchSize})`, db), batchSize, apiRequestLogMaxBatches);
  // The newest row over the cap, read once; as text, which keeps its microseconds.
  const [cutoff] = await withTenant(scope, (tx) => tx.$queryRaw<{ id: string; at: string }[]>`SELECT id::text AS id, created_at::text AS at
    FROM api_request_log WHERE account_id=${accountId}::uuid ORDER BY created_at DESC, id DESC OFFSET ${maxRows} LIMIT 1`, db);
  if (!cutoff) return old;
  return old + await inBatches(() => withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM api_request_log WHERE id IN (
    SELECT id FROM api_request_log WHERE account_id=${accountId}::uuid
      AND (created_at, id) <= (${cutoff.at}::timestamptz, ${cutoff.id}::uuid) LIMIT ${batchSize})`, db), batchSize, apiRequestLogMaxBatches);
}

/**
 * Khaga Support files past retention in one workspace: drafts after 30 days or once their uploader
 * left the workspace, and sent files 12 months after their ticket closed. Objects are deleted before
 * rows, so a storage failure leaves the rows for the next sweep. Returns rows removed.
 */
async function sweepSupportFiles(accountId: string): Promise<number> {
  const db = getWorkerPrisma();
  const scope = { accountId, role: 'owner' } as const;
  let removed = 0;
  for (let i = 0; i < DATA_RETENTION.maxBatches; i++) {
    const rows = await withTenant(scope, (tx) => tx.$queryRaw<{ id: string; object_key: string }[]>`SELECT a.id::text, a.object_key
      FROM support_attachments a
      WHERE a.account_id=${accountId}::uuid AND (
        (a.state='draft' AND (a.created_at < now() - make_interval(days => ${DATA_RETENTION.supportDraftDays}::int)
          OR NOT EXISTS (SELECT 1 FROM account_memberships m WHERE m.account_id=a.account_id AND m.user_id=a.user_id)))
        OR (a.state='attached' AND EXISTS (SELECT 1 FROM support_conversations c WHERE c.account_id=a.account_id
          AND c.id=a.conversation_id AND c.closed_at < now() - make_interval(months => ${DATA_RETENTION.supportClosedFileMonths}::int))))
      ORDER BY a.created_at LIMIT ${DATA_RETENTION.supportFileBatch}`, db);
    if (!rows.length) break;
    await deleteSupportObjects(accountId, rows.map((r) => r.object_key));
    removed += await withTenant(scope, (tx) => tx.$executeRaw`DELETE FROM support_attachments
      WHERE account_id=${accountId}::uuid AND id = ANY(${rows.map((r) => r.id)}::uuid[])`, db);
    if (rows.length < DATA_RETENTION.supportFileBatch) break;
  }
  return removed;
}
