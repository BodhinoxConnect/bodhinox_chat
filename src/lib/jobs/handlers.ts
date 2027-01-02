import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { campaignProductsNow } from '@/lib/broadcasts/campaign-products';
import { payloadRange, scheduledSlotsBetween, scheduleRange } from './schedule';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { createAdminClient } from '@/lib/data/admin';
import {
  processWebhook,
  processInboundActions,
  retryProviderStatus,
  type InboundActionsPayload,
} from '@/lib/whatsapp/process-webhook';
import { processedWebhookShell } from '@/lib/whatsapp/webhook-shell';
import {
  expireAwaitingReplies,
  resumePendingExecution,
} from '@/lib/automations/engine';
import {
  executeScheduledOccurrence,
  queueScheduledOccurrence,
  recordSkippedOccurrence,
  ScheduledAudienceError,
} from './scheduled-audience';
import { resolveFallbackPolicy } from '@/lib/flows/fallback';
import { handleFlowReplay, handleFlowTimer, staleSince } from '@/lib/flows/engine';
import { withTenant } from '@/lib/db/tenant';
import {
  deliverBroadcast,
  finalizeBroadcastStatus,
  BroadcastError,
  MAX_THROTTLE_RETRIES,
  throttleDelayMs,
} from '@/lib/whatsapp/broadcast-core';
import {
  planBroadcastResume,
  type ResumeScope,
} from '@/lib/whatsapp/broadcast-resume';
import {
  broadcastDispatchable,
  claimBroadcastStart,
  failDeletedTemplatePeople,
  lockBroadcastDelivery,
  prepareFailedRetry,
  unlockBroadcastDelivery,
} from '@/lib/broadcasts/schedule';
import { settleInstagramSends } from '@/lib/broadcasts/instagram-sent';
import { broadcastHalted } from '@/lib/broadcasts/pause';
import { checkCampaignMediaLinks, LINK_RECHECK_DELAY_MS } from '@/lib/broadcasts/person-media';
import { parallelSends } from '@/lib/broadcasts/parallel-sends';
import { requeueForSendWindow } from '@/lib/broadcasts/send-window';
import { waitsWithoutPass } from '@/lib/broadcasts/several-numbers';
import { broadcastChannel, deliverInstagramBroadcast, showInstagramWait } from '@/lib/broadcasts/instagram';
import { NUMBER_DISCONNECTED_REASON } from '@/lib/whatsapp/number-admin';
import { paceBulkSend } from '@/lib/whatsapp/send-pacing';
import { haltCampaigns } from '@/lib/whatsapp/send-refusals';
import { makeCostClaimer } from '@/lib/broadcasts/cost-cap';
import { campaignCostCapEnabled } from '@/lib/broadcasts/cost-cap-flag';
import { campaignControl, dayWaitUntil, markWaiting, numbersOfPass, othersHaveRoom } from '@/lib/broadcasts/daily-limit';
import { dueRecipients, moveHeld, nextDayTime, nextTime, queueNextTime, queueWaiting, timedCampaign, tryAgainLater } from '@/lib/broadcasts/local-time';
import { whatsappSpendReportEnabled } from '@/lib/analytics/spend-config';
import { withJobScope } from './scope';
import { enqueueJob, enqueueTenantJobs, type Job } from './queue';
import { deliverQueuedWebhook } from '@/lib/webhooks/deliver';
import { HEALTH_SYNC_JOB, scheduleHealthSync, syncNumberHealth } from '@/lib/whatsapp/health-sync';
import { COMMERCE_EVENT_JOB, handleCommerceEventJob } from '@/lib/commerce/event-rules';
import { heldRecipientIds, markWorkDone, queueCampaignWakeUp, retryStillWaits, WORK_DONE } from '@/lib/send-guard/campaign';
import { handleInboxJob, isInboxJob, scheduleInboxSweeps } from '@/lib/inbox/jobs';
import { isAppointmentJobType } from '@/lib/appointments/types';
import { NOTIFICATION_DIGEST_JOB, scheduleNotificationDigests, sendNotificationDigest } from '@/lib/notifications/digest';

/** Time budget of one campaign pass of pending recipients before it queues the next pass. */
export const BROADCAST_PASS_BUDGET_MS = 30_000;
const uuid = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value))
    throw new Error('Invalid job identifier');
  return value;
};
/** A job's attempt/version counter: a positive integer, else the contract is invalid. */
const counter = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('Invalid job counter');
  return value as number;
};
/** A version number: a positive integer. */
const positive = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error('Invalid job counter');
  return value as number;
};
export async function scheduleWork() {
  const prisma = getWorkerPrisma();
  const accounts = await prisma.$queryRaw<
    { account_id: string }[]
  >`SELECT * FROM crm_accounts_for_scheduling()`;
  const now = Date.now();
  const window = Math.floor(now / 30_000);
  // Cron minutes since the last one queued, so a busy, restarting or deploying worker misses none
  // (bounded; slots are deduplicated, so an overlap never fires twice).
  // Unreadable (e.g. code running before its migration): the current minute alone, as before.
  const last = await prisma.$queryRaw<{ last_minute: Date }[]>`
    SELECT last_minute FROM worker_schedule_state WHERE name='automation.schedule'`
    .catch(() => { console.error('[worker] schedule state unavailable; scheduling the current minute only'); return null; });
  const range = scheduleRange(last?.[0]?.last_minute ?? null, now);
  if (range.missed > 0)
    console.error('[worker] automation schedule gap longer than the catch-up window', { skippedMinutes: range.missed });
  // Every workspace's job in one statement; the dedupe keys are the ones queued one by one before.
  await enqueueTenantJobs(
    'automation.schedule',
    { minute: range.to.toISOString(), from: range.from.toISOString() },
    accounts.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `schedule:${account_id}:${window}` }))
  );
  // Advanced only after every workspace's job is queued; a failure re-covers the range next time.
  if (last)
    await prisma.$executeRaw`INSERT INTO worker_schedule_state(name,last_minute) VALUES('automation.schedule',${range.to})
      ON CONFLICT(name) DO UPDATE SET last_minute=GREATEST(worker_schedule_state.last_minute,EXCLUDED.last_minute),updated_at=NOW()`;
  // Number health every six hours; its failure must not stop automation scheduling.
  await scheduleHealthSync().catch(() => console.error('[worker] health sync scheduling failed'));
  // Template sync from Meta once a day per workspace with a connected number; likewise independent.
  await import('@/lib/whatsapp/template-sync-job').then((m) => m.scheduleTemplateSync())
    .catch(() => console.error('[worker] template sync scheduling failed'));
  // Message costs from Meta's pricing analytics once a day per workspace; likewise independent.
  await import('@/lib/whatsapp/message-cost-sync').then((m) => m.scheduleMessageCostSync())
    .catch(() => console.error('[worker] message cost sync scheduling failed'));
  // Inbox SLA and auto-resolve sweeps; likewise independent.
  await scheduleInboxSweeps().catch(() => console.error('[worker] inbox sweep scheduling failed'));
  // v2.0-a: WhatsApp calls left ringing (returns 0 without a query while the calling switch is off).
  await import('@/lib/whatsapp/calling/sweep').then((m) => m.scheduleCallSweeps())
    .catch(() => console.error('[worker] call sweep scheduling failed'));
  // v1.1-e: numbers whose phone app has been silent for days (returns 0 without a query while its switch is off).
  await import('@/lib/whatsapp/phone-app-inactivity').then((m) => m.schedulePhoneAppInactivity())
    .catch(() => console.error('[worker] phone app inactivity scheduling failed'));
  // v1.3-d: the summary of failed automations (returns 0 without a query while its switch is off).
  await import('@/lib/automations/failure-summary').then((m) => m.scheduleFailureSummaries())
    .catch(() => console.error('[worker] failure summary scheduling failed'));
  // v1.5-k: the daily automation health check, one job per workspace (returns 0 without a query while its switch is off).
  await import('@/lib/automations/doctor/scan').then((m) => m.scheduleHealthScans())
    .catch(() => console.error('[worker] automation health scheduling failed'));
  // Due reminders and scheduled replies (Stage 4): one job per workspace with something due.
  await import('@/lib/inbox/follow-up-jobs').then((m) => m.scheduleFollowUpSweeps())
    .catch(() => console.error('[worker] inbox follow-up scheduling failed'));
  // v1.3-h: due task reminders, one job per workspace (returns 0 without a query while its switch is off).
  await import('@/lib/tasks/reminders').then((m) => m.scheduleTaskReminders())
    .catch(() => console.error('[worker] task reminder scheduling failed'));
  // v2.2-e: customer tickets due soon or overdue, one job per workspace (returns 0 without a query while its switch is off).
  await import('@/lib/customer-tickets/due').then((m) => m.scheduleTicketDueSweeps())
    .catch(() => console.error('[worker] ticket due scheduling failed'));
  // v1.3-i: deals closing soon, once a day per workspace (returns 0 without a query while its switch is off).
  await import('@/lib/tasks/deal-closing').then((m) => m.scheduleDealClosingReminders())
    .catch(() => console.error('[worker] deal closing scheduling failed'));
  // v1.4-i: best-customer groups, once a night per workspace with a buyer (returns 0 without a query while its switch is off).
  await import('@/lib/commerce/rfm').then((m) => m.scheduleRfmRefresh())
    .catch(() => console.error('[worker] rfm refresh scheduling failed'));
  // v1.4-j: win-back messages, one scan a day per workspace that turned them on (returns 0 without a query while its switch is off).
  await import('@/lib/commerce/winback').then((m) => m.scheduleWinbackScans())
    .catch(() => console.error('[worker] win-back scheduling failed'));
  // Backlog 357: products bought together, counted once a night, and the daily scan for the message with a recommended product
  // (both return 0 without a query while their switch is off).
  await import('@/lib/commerce/product-picks').then((m) => m.scheduleProductPairs())
    .catch(() => console.error('[worker] product pair scheduling failed'));
  await import('@/lib/commerce/product-pick-message').then((m) => m.schedulePickScans())
    .catch(() => console.error('[worker] product pick scheduling failed'));
  // Planned shop designs whose job ran out of attempts, once an hour.
  await import('@/lib/commerce/shop-publish-plans').then((m) => m.reviveThemePlanJobs())
    .catch(() => console.error('[worker] planned shop design retry failed'));
  // Notification email digests every 30 minutes per workspace; nothing while SMTP is not configured.
  await scheduleNotificationDigests().catch(() => console.error('[worker] notification digest scheduling failed'));
  // Browser push wake-ups every 30 seconds per workspace; nothing while VAPID keys are not configured.
  await import('@/lib/notifications/push-delivery').then((m) => m.scheduleNotificationPushes())
    .catch(() => console.error('[worker] notification push scheduling failed'));
  // Billing grace expiry, trial ends, scheduled changes and unconfirmed provider calls; while billing is off,
  // only the time-based steps (grace expiry, trials and paid-until dates set in the platform console).
  await import('@/lib/billing/subscriptions').then((m) => m.scheduleBillingSweeps())
    .catch(() => console.error('[worker] billing sweep scheduling failed'));
  // Hourly expiry of 30-day-old report files.
  await import('@/lib/analytics/reports').then((m) => m.scheduleReportSweeps())
    .catch(() => console.error('[worker] report sweep scheduling failed'));
  // Hourly expiry of 24-hour chat export files, whatever CHAT_EXPORT_V2_ENABLED says.
  await import('@/lib/jobs/chat-export').then((m) => m.scheduleChatExportSweeps())
    .catch(() => console.error('[worker] chat export sweep scheduling failed'));
  // Scheduled report delivery: every 5 minutes, one job per workspace with a due schedule.
  await import('@/lib/analytics/report-schedules').then((m) => m.scheduleReportSchedules())
    .catch(() => console.error('[worker] report schedule scheduling failed'));
  // Meta ads insights and lead backfill; nothing while META_ADS_ENABLED is off or unconfigured.
  await import('@/lib/meta-ads/schedule').then((m) => m.scheduleMetaAds())
    .catch(() => console.error('[worker] meta ads scheduling failed'));
  // IndiaMART enquiries (ie-g): the workspaces whose next pull is due; nothing while INDIAMART_ENABLED is off.
  await import('@/lib/integrations/indiamart/schedule').then((m) => m.scheduleIndiamartPulls())
    .catch(() => console.error('[worker] indiamart scheduling failed'));
  // Backlog 276: workspaces with something to send to CleverTap, once a minute; nothing while CLEVERTAP_ENABLED is off.
  await import('@/lib/integrations/clevertap/push').then((m) => m.scheduleClevertapPushes())
    .catch(() => console.error('[worker] clevertap scheduling failed'));
  // Customer payments: every 10 minutes per workspace, reconcile unknown links and refunds (never re-sends).
  await import('@/lib/payments/reconcile-sweep').then((m) => m.scheduleReconcileSweeps())
    .catch(() => console.error('[worker] payment reconcile scheduling failed'));
  // Zoom meetings and Shiprocket shipments: every 30 minutes, only for workspaces with a live connection and open work.
  await import('@/lib/fulfilment/sweep').then((m) => m.scheduleFulfilmentSweeps())
    .catch(() => console.error('[worker] fulfilment sweep scheduling failed'));
  // Instagram token refresh and health, daily per workspace with a live account; nothing while INSTAGRAM_ENABLED is off.
  await import('@/lib/instagram/token-sweep').then((m) => m.scheduleInstagramSweeps())
    .catch(() => console.error('[worker] instagram sweep scheduling failed'));
  // v2.4-h: daily account insights per workspace with a live account; nothing while IG_INSIGHTS_ENABLED is off.
  await import('@/lib/instagram/account-insights').then((m) => m.scheduleInstagramInsights())
    .catch(() => console.error('[worker] instagram insights scheduling failed'));
  // Customers' Instagram profile photos, hourly per workspace with a live account; nothing while INSTAGRAM_PROFILE_PHOTOS_ENABLED is off.
  await import('@/lib/instagram/profile-photo').then((m) => m.scheduleInstagramPhotoRefresh())
    .catch(() => console.error('[worker] instagram photo refresh scheduling failed'));
  // v2.4-d: caption-code posts, every 2 minutes per workspace with a waiting code; nothing while IG_CAPTION_CODE_ENABLED is off.
  await import('@/lib/instagram/caption-codes').then((m) => m.scheduleCaptionCodePolls())
    .catch(() => console.error('[worker] instagram caption code scheduling failed'));
  // Backlog 270: automations in line for the next posts, every 2 minutes per workspace; nothing while IG_COMMENT_SELLING_ENABLED is off.
  await import('@/lib/instagram/next-posts').then((m) => m.scheduleNextPostPolls())
    .catch(() => console.error('[worker] instagram next post scheduling failed'));
  // v3.3-d: Instagram posts due soon, to publish or to settle, one job per workspace; nothing while INSTAGRAM_ENABLED is off.
  await import('@/lib/instagram/scheduled-posts').then((m) => m.scheduleInstagramPosts())
    .catch(() => console.error('[worker] instagram post scheduling failed'));
  // Stage 3: subscribe accounts connected earlier to live_comments, once per workspace; nothing while the flag is off.
  await import('@/lib/instagram/resubscribe').then((m) => m.scheduleInstagramResubscribe())
    .catch(() => console.error('[worker] instagram resubscribe scheduling failed'));
  // fix-g: subscribe Shopify stores connected earlier to refunds/create, once per store; nothing while EXTERNAL_ORDERS_ENABLED is off.
  await import('@/lib/integrations/shopify/resubscribe').then((m) => m.scheduleShopifyResubscribe())
    .catch(() => console.error('[worker] shopify resubscribe scheduling failed'));
  // B02: renew the access of quiet Shopify stores before it ends, and (SHOPIFY_EXPIRING_TOKENS_ENABLED) exchange lasting tokens.
  await import('@/lib/integrations/shopify/token-upkeep').then((m) => m.scheduleShopifyTokenUpkeep())
    .catch(() => console.error('[worker] shopify token upkeep scheduling failed'));
  // Backlog 333: hourly product reads per store with the sync on; while PRODUCT_SYNC_ENABLED is off it only ends dead ones.
  await import('@/lib/commerce/catalogue/product-sync-schedule').then((m) => m.scheduleProductSyncs())
    .catch(() => console.error('[worker] product sync scheduling failed'));
  // Instagram AI comment replies: every 5 minutes per workspace with AI comment work; nothing while Instagram or AI is off.
  await import('@/lib/instagram/ai-comments').then((m) => m.scheduleAiCommentSweeps())
    .catch(() => console.error('[worker] instagram ai comment scheduling failed'));
  // Sequences (Stage 5): every 30 seconds, one job per workspace with a due message; nothing while Instagram is off.
  await import('@/lib/sequences/jobs').then((m) => m.scheduleSequenceSweeps())
    .catch(() => console.error('[worker] sequence scheduling failed'));
  // AI assistant data retention: daily per workspace with something due.
  await import('@/lib/ai/retention').then((m) => m.scheduleAiRetention())
    .catch(() => console.error('[worker] ai retention scheduling failed'));
  // SaaS billing: daily provider-state comparison per subscribed workspace (opens reconciliation
  // items, changes nothing); nothing while billing is off.
  await import('@/lib/billing/reconciliation').then((m) => m.scheduleBillingReconcile())
    .catch(() => console.error('[worker] billing reconcile scheduling failed'));
  // Usage ledger housekeeping (settled/released rows older than 13 months); independent of billing keys.
  await import('@/lib/jobs/usage-housekeeping').then((m) => m.scheduleUsageHousekeeping())
    .catch(() => console.error('[worker] usage housekeeping scheduling failed'));
  // fix-l: OpenRouter price refresh, one job per UTC day; nothing while AI_ENABLED is off.
  await import('@/lib/ai/price-refresh').then((m) => m.scheduleAiPriceRefresh())
    .catch(() => console.error('[worker] ai price refresh scheduling failed'));
  // Usage alerts at 80% and 100% of a finite limit: every 3 hours per workspace with one; independent of billing keys.
  await import('@/lib/billing/usage-alerts').then((m) => m.scheduleUsageAlerts())
    .catch(() => console.error('[worker] usage alert scheduling failed'));
  // Daily analytics summary: one bulk-lane job per workspace per local day (yesterday and two days before re-rolled).
  await import('@/lib/analytics/rollup-job').then((m) => m.scheduleAnalyticsRollups())
    .catch(() => console.error('[worker] analytics rollup scheduling failed'));
  // v3.0-e: business-hours reply times, every 15 minutes per workspace that measures them; nothing while the switch is off.
  await import('@/lib/analytics/reply-open-times').then((m) => m.scheduleReplyOpenTimes())
    .catch(() => console.error('[worker] reply open time scheduling failed'));
  // Workspace exports: expire ready files after 7 days and fail stuck exports.
  await import('@/lib/jobs/workspace-export').then((m) => m.scheduleWorkspaceExportSweeps())
    .catch(() => console.error('[worker] workspace export sweep scheduling failed'));
  // Hourly retention: done/failed jobs, processed webhook receipts and old realtime events.
  await import('@/lib/jobs/data-retention').then((m) => m.scheduleDataRetention())
    .catch(() => console.error('[worker] data retention scheduling failed'));
  // Khaga Support link: pending events whose job ran while the link was off; nothing while it is off.
  await import('@/lib/support/link/deliver').then((m) => m.sweepSupportLink())
    .catch(() => console.error('[worker] support link sweep failed'));
  // P3 row 10a: hourly contact_date flow sweeps per workspace; nothing while AUTOMATION_RULES_INTO_FLOWS_ENABLED is off.
  await import('@/lib/flows/contact-event-start').then((m) => m.scheduleFlowDateSweeps())
    .catch(() => console.error('[worker] flow date sweep scheduling failed'));
  // v1.4-f: proven shop addresses are checked once a day; nothing while SHOP_CUSTOM_DOMAIN_ENABLED is off.
  await import('@/lib/commerce/shop-domains').then((m) => m.scheduleShopDomainChecks())
    .catch(() => console.error('[worker] shop address check scheduling failed'));
  // v2.4-e2: the link page's Instagram grid, every 6 hours per workspace that has it on; nothing while LINK_PAGE_V2_ENABLED is off.
  await import('@/lib/commerce/link-page-grid-sweep').then((m) => m.scheduleLinkPageGridRefresh())
    .catch(() => console.error('[worker] link page grid scheduling failed'));
  // Closed workspaces past their grace period: a dry run unless WORKSPACE_PURGE_ENABLED=true.
  await import('@/lib/privacy/workspace-purge').then((m) => m.scheduleWorkspacePurges())
    .catch(() => console.error('[worker] workspace purge scheduling failed'));
  // v3.2-c: API keys that expire soon, once an hour per workspace (returns 0 without a query while its switch is off).
  await import('@/lib/api-keys/expiry-reminders').then((m) => m.scheduleApiKeyExpiryReminders())
    .catch(() => console.error('[worker] api key expiry scheduling failed'));
}
export async function handleJob(job: Job, assertLease: () => void = () => {}) {
  assertLease();
  if (job.type === 'whatsapp.webhook') {
    const id = uuid(job.payload.receiptId);
    const rows = await getWorkerPrisma().$queryRaw<
      { payload: Parameters<typeof processWebhook>[0]; status: string }[]
    >`SELECT payload,status FROM webhook_receipts WHERE id=${id}::uuid`;
    if (!rows[0] || rows[0].status === 'processed') return;
    await processWebhook(rows[0].payload, assertLease);
    // Processed: keep ids and types only (no message text, media links or phone numbers); the dedupe key stays.
    await getWorkerPrisma()
      .$executeRaw`UPDATE webhook_receipts SET status='processed', payload=${JSON.stringify(processedWebhookShell(rows[0].payload))}::jsonb WHERE id=${id}::uuid`;
    return;
  }
  if (job.type === 'billing.event')
    // One verified billing webhook event; the workspace is resolved from its subscription.
    return (await import('@/lib/billing/subscriptions')).handleBillingEventJob(job.payload);
  if (job.type === 'meta.page_webhook')
    // One verified Page webhook delivery; each leadgen change is resolved to its workspace by Page id.
    return (await import('@/lib/meta-ads/jobs')).handleMetaPageWebhookJob(job.payload, assertLease);
  if (job.type === 'instagram.webhook')
    // One verified Instagram webhook delivery; each entry is resolved to its workspace by entry[].id.
    return (await import('@/lib/instagram/jobs')).handleInstagramWebhookJob(job.payload, assertLease);
  if (job.type === 'messenger.webhook')
    // One Page's Messenger events of a verified delivery (v2.3-f); resolved to its workspace by Page id.
    return (await import('@/lib/messenger/jobs')).handleMessengerWebhookJob(job.payload, assertLease);
  if (job.type === 'data.retention_sweep') {
    await (await import('@/lib/jobs/data-retention')).runDataRetentionSweep();
    return;
  }
  if (job.type === 'ai.price_refresh') {
    // Platform-wide list prices; belongs to no workspace.
    await (await import('@/lib/ai/price-refresh')).runAiPriceRefresh(assertLease);
    return;
  }
  if (job.type === 'status.confirm_email')
    // v1.4-n: the status page belongs to no workspace; the row is claimed before its one email is sent.
    return (await import('@/lib/status/jobs')).sendStatusConfirmEmail(job.payload);
  if (job.type === 'status.notify') {
    await (await import('@/lib/status/jobs')).runStatusNotify(job.payload, assertLease, { jobId: job.id });
    return;
  }
  if (job.type === 'support.link_deliver') {
    // One support-link event to the SOP app; the event row names its workspace (no job tenant, so a purge keeps it).
    await (await import('@/lib/support/link/deliver')).deliverOutboxJob(job);
    return;
  }
  if (job.type === 'workspace.purge_storage')
    // Stored files of an already purged workspace (its row, and so its tenant, is gone).
    return (await import('@/lib/privacy/workspace-purge')).runWorkspacePurgeStorage(job.payload);
  const accountId = uuid(job.tenant_id);
  return withJobScope({ accountId, role: 'owner' }, async () => {
    const db = createAdminClient({ accountId, role: 'owner' });
    if (job.type === 'inbound.actions') {
      if (job.payload.accountId !== accountId)
        throw new Error('Inbound job tenant mismatch');
      await processInboundActions(
        job.payload as unknown as InboundActionsPayload,
        assertLease
      );
    } else if (job.type === 'whatsapp.status_retry') {
      await retryProviderStatus(accountId, job.payload);
    } else if (job.type === 'broadcast.dispatch') {
      const broadcastId = uuid(job.payload.broadcastId);
      // Left by an earlier run of this job; the jobs queued below copy the payload.
      delete job.payload[WORK_DONE];
      let scope: ResumeScope =
        job.payload.scope === 'failed' || job.payload.scope === 'all'
          ? job.payload.scope
          : 'pending';
      // Consecutive throttled passes so far; drives backoff and the retry cap.
      const throttles = Number.isInteger(job.payload.throttles) ? (job.payload.throttles as number) : 0;
      // A campaign ends once: not while a pass of "Retry failed" is still to come.
      const settle = async (onlySending = false) => {
        if (await retryStillWaits(accountId, broadcastId, job)) return;
        // Instagram: people a stopped worker left without a result get it before the campaign ends.
        await withTenant({ accountId, role: 'owner' }, (tx) => settleInstagramSends(tx, accountId, broadcastId), getWorkerPrisma());
        await finalizeBroadcastStatus(db, broadcastId, onlySending);
      };
      // A cancelled campaign, or one scheduled for later, sends nothing.
      if (!(await broadcastDispatchable(accountId, broadcastId))) {
        // The workspace or its plan holds it: a campaign with a time per person asks again by itself.
        await tryAgainLater(accountId, broadcastId, job.payload, job.id);
        // A later pass of "Retry failed" that is held (the workspace is suspended): nobody else would settle the campaign.
        if (scope !== 'pending') await settle(true);
        return;
      }
      // The last attempt of this job: the next one is queued before it, so that not even a worker that dies here ends such a campaign.
      if (job.attempts >= job.max_attempts) await tryAgainLater(accountId, broadcastId, job.payload, job.id);
      // Quiet hours: outside the campaign's send window this pass waits for it to open (lib/broadcasts/send-window).
      if (await requeueForSendWindow(accountId, broadcastId, job.payload, job.id)) return;
      const lock = await lockBroadcastDelivery(accountId, broadcastId);
      if (!lock) {
        // Another pass is running; try again shortly instead of sending in parallel.
        await enqueueJob('broadcast.dispatch', job.payload, {
          tenantId: accountId,
          runAt: new Date(Date.now() + 60_000),
          // As for every follow-up job here: Resume runs a job row again with the same id, so an earlier run's job may have this key.
          requeueCompleted: true,
          dedupeKey: `broadcast:${broadcastId}:wait:${job.id}`,
        });
        return;
      }
      // The next pass starts after this one released the delivery lock (else it would wait 60 s).
      const nextPassAt = () => new Date(Date.now() + 2_000);
      // A links pass of "Retry failed" carries the pass of pending people that must wait for it (`pendingAfter`).
      const pendingAfter = job.payload.pendingAfter === true;
      // The numbers a limited member who asked for this "Retry failed" may use (resume route). Without them, and for any other pass: every number.
      const allowed = scope === 'failed' && Array.isArray(job.payload.allowedNumbers) ? job.payload.allowedNumbers.map(String) : undefined;
      // Backlog 92: a campaign with a time per person goes on by its people's times (lib/broadcasts/local-time); null for every other one.
      let timed: Awaited<ReturnType<typeof timedCampaign>> = null;
      let failed = false;
      // Backlog 74: a campaign with several numbers; null for every other one, undefined until it was read. Decided by the people, never by the switch.
      let several: Awaited<ReturnType<typeof numbersOfPass>> | undefined;
      const queuePendingPass = async () => {
        // People who wait on a number that member may not use are not started by it: they wait for their own pass, or Resume.
        if (allowed && (await numbersOfPass(accountId, broadcastId, 'pending'))?.all.some((id) => !allowed.includes(id))) return;
        const { pendingAfter: _after, recipientIds: _ids, allowedNumbers: _allowed, ...rest } = job.payload;
        void _after; void _ids; void _allowed;
        return enqueueJob('broadcast.dispatch', { ...rest, scope: 'pending', throttles: 0 }, {
          tenantId: accountId,
          runAt: nextPassAt(),
          requeueCompleted: true,
          dedupeKey: `broadcast:${broadcastId}:next:${job.id}`,
        });
      };
      // A pass that stopped goes on when its send window opens. When its people were moved to another number (backlog 74), which only
      // happens to a pass that lost its lock, nobody else would go on with them.
      const afterStop = async (payload: Record<string, unknown>) => {
        if (await requeueForSendWindow(accountId, broadcastId, payload, job.id)) return;
        if (await withTenant({ accountId, role: 'owner' }, (tx) => waitsWithoutPass(tx, accountId, broadcastId, job.id), getWorkerPrisma())) await queuePendingPass();
      };
      try {
        // A member's Pause is read between recipients; a paused pass leaves the rest pending.
        const shouldStop = () => broadcastHalted(accountId, broadcastId, undefined, several === null);
        // A pass of pending recipients ends after about 30 s and queues the next one, so one large
        // campaign takes turns with other workspaces' bulk work. Only pending rows: each one leaves
        // 'pending' once handled, so every pass makes progress, and the per-recipient send intents
        // keep a recipient from being sent twice across passes. Retry-failed passes are not cut.
        const deadline = scope === 'pending' ? Date.now() + BROADCAST_PASS_BUDGET_MS : undefined;
        const channel = await broadcastChannel(accountId, broadcastId);
        if (channel === 'sms')
          return await (await import('@/lib/broadcasts/sms')).runSmsBroadcastPass(accountId, broadcastId, { id: job.id, payload: job.payload },
            { assertLease, shouldStop, deadline: Date.now() + BROADCAST_PASS_BUDGET_MS, settle });
        if (channel === 'instagram') {
          // Instagram: free text inside each recipient's 24-hour window (lib/broadcasts/instagram).
          if (!(await claimBroadcastStart(accountId, broadcastId))) return;
          const pass = await deliverInstagramBroadcast(accountId, broadcastId, scope, { assertLease, shouldStop, deadline,
            // As `allowed` above: the accounts the member who asked for this "Retry failed" may use.
            ...(scope === 'failed' && Array.isArray(job.payload.allowedAccounts) ? { allowedAccounts: job.payload.allowedAccounts.map(String) } : {}),
            // The wake-up of a "Retry failed" that waited: only the people it left.
            ...(scope === 'failed' ? { only: heldRecipientIds(job.payload) } : {}) });
          // Paused, cancelled, or its send window closed (then the pass waits for the window to reopen).
          if (pass.stopped) { await requeueForSendWindow(accountId, broadcastId, job.payload, job.id); return; }
          // Backlog 262: Instagram limits the account of everybody left. One wake-up when the first account goes on; the job comes before the mark.
          if (pass.heldUntil) {
            await queueCampaignWakeUp({ accountId, broadcastId, scope, payload: scope === 'pending' ? { broadcastId } : job.payload, jobId: job.id,
              until: pass.heldUntil, held: pass.held });
          } else if (pass.remaining > 0 && scope === 'pending') {
            await enqueueJob('broadcast.dispatch', { broadcastId, scope: 'pending' }, {
              tenantId: accountId,
              runAt: nextPassAt(),
              requeueCompleted: true,
              dedupeKey: `broadcast:${broadcastId}:next:${job.id}`,
            });
            await settle();
            return;
          }
          await settle();
          await showInstagramWait(accountId, broadcastId);
          return;
        }
        timed = await timedCampaign(accountId, broadcastId);
        // Its waiting people always go by their time: the failed ones now, then the job for the others.
        if (timed && scope === 'all') scope = 'failed';
        // One "Retry failed" request: rows Meta failed after accepting them get a new send.
        if (scope !== 'pending' && job.payload.retryId !== undefined)
          await prepareFailedRetry(accountId, broadcastId, uuid(job.payload.retryId), scope, allowed);
        // The next pass of a "Retry failed" (quiet hours, or links still to check): only the people that pass left.
        let only = scope === 'pending' ? undefined : heldRecipientIds(job.payload);
        several = await numbersOfPass(accountId, broadcastId, scope, allowed);
        // The job comes first, so a crash in between never leaves the campaign waiting without one.
        const waitForNextDay = async (held: string[], goesOn = false, payload = job.payload) => {
          const until = timed ? await nextDayTime(accountId, broadcastId, timed, held) : await dayWaitUntil(accountId, broadcastId);
          if (!timed || scope === 'failed')
            await queueCampaignWakeUp({ accountId, broadcastId, scope, payload, jobId: job.id, until, held });
          // Others still wait on numbers with room: only the people held here wait, and the campaign goes on.
          if (goesOn) return;
          if (timed && (await nextTime(accountId, broadcastId)) !== null) await queueWaiting(accountId, broadcastId, job.payload, job.id, until);
          await markWaiting(accountId, broadcastId, until);
        };
        // Every number people still wait on is full for today. One of them alone only holds its own people (the plan leaves them out).
        if (scope === 'pending' && several?.all.length && several.full.length === several.all.length) {
          if (await claimBroadcastStart(accountId, broadcastId)) await waitForNextDay([]);
          return;
        }
        if (timed && scope === 'pending') {
          only = await dueRecipients(accountId, broadcastId, timed, { deadline: deadline!, assertLease, full: several?.full });
          if (!only.length) {
            if ((await nextTime(accountId, broadcastId)) === null) await settle();
            // Started, though nobody's time has come: it shows as sending and waits. Not when it was paused or cancelled.
            else if (await claimBroadcastStart(accountId, broadcastId)) await queueNextTime(accountId, broadcastId, job.payload, job.id, undefined, several?.full);
            return;
          }
        }
        let { plan, remaining } = await planBroadcastResume(db, accountId, broadcastId, scope, only, several);
        // v3.1-a: a picture or file per person. Every link is checked before the first message goes out; people whose link
        // cannot be used are failed with the reason, and the rest is planned again without them.
        if (scope === 'pending' && plan.personMediaKind) {
          const phase = await checkCampaignMediaLinks(accountId, broadcastId, plan.personMediaKind,
            { deadline: deadline!, assertLease, shouldStop });
          if (phase.stopped) return await afterStop(job.payload);
          if (!phase.done) {
            await enqueueJob('broadcast.dispatch', { broadcastId, scope: 'pending' }, {
              tenantId: accountId,
              runAt: phase.waiting ? new Date(Date.now() + LINK_RECHECK_DELAY_MS) : nextPassAt(),
              requeueCompleted: true,
              dedupeKey: `broadcast:${broadcastId}:media:${job.id}`,
            });
            return;
          }
          if (phase.worked) ({ plan, remaining } = await planBroadcastResume(db, accountId, broadcastId, scope, only, several));
        }
        if (timed && scope === 'pending') {
          const place = new Map(only!.map((id, i) => [id, i]));
          plan.planned.sort((a, b) => place.get(a.recipientRowId)! - place.get(b.recipientRowId)!);
        }
        // Claimed only once the plan succeeded, so a planning error leaves the status as it was.
        const templates = [{ versionId: null as string | null, row: plan.templateRow },
          ...[...(plan.versions ?? [])].map(([versionId, version]) => ({ versionId, row: version.templateRow }))]
          .flatMap(({ versionId, row }) => (row?.id ? [{ versionId, templateId: row.id }] : []));
        if (!(await claimBroadcastStart(accountId, broadcastId, templates.map((t) => t.templateId), scope === 'failed'))) {
          // Cancelled, paused or not due: nothing to do. Its template deleted since the plan: the campaign ends visibly.
          const pending = scope !== 'failed' || pendingAfter;
          const ended = await failDeletedTemplatePeople(accountId, broadcastId, templates, { pending, assertLease });
          if (!ended) return;
          await settle();
          if (ended.left && pending) await queuePendingPass();
          return;
        }
        // Backlog 75: every product must still be shown in the catalogue of the campaign's number, or nothing of this batch goes out.
        const chosen = plan.sendExtras?.products;
        const kinds = (plan.versions ? [...plan.versions.values()] : [plan]).map((content) => content.templateRow?.template_kind);
        if (chosen || kinds.some(isProductTemplateKind)) {
          const { products, problem } = await withTenant({ accountId, role: 'owner' },
            (tx) => campaignProductsNow(tx, accountId, { kinds, products: chosen, whatsappConfigIds: plan.several ?? [plan.whatsappConfigId] }), getWorkerPrisma());
          if (problem) {
            await withTenant({ accountId, role: 'owner' }, (tx) => haltCampaigns(tx, accountId,
              { broadcastId, reason: 'products_unavailable', productsMissing: problem === 'products_missing' }), getWorkerPrisma());
            console.warn('[worker] broadcast paused', { broadcastId, reason: problem });
            return;
          }
          plan.sendExtras = { ...plan.sendExtras, products };
        }
        // ie-e: the estimated cost of each message is claimed before it is sent; at a cap the campaign pauses.
        const claimCost = campaignCostCapEnabled()
          ? await makeCostClaimer(accountId, broadcastId, (versionId) =>
              (versionId ? plan.versions?.get(versionId)?.templateRow?.category : undefined) ?? plan.templateRow?.category)
          : undefined;
        // Backlog 79: the check before each send and the number's own daily limit; null (switch off, no limit, no own times) changes nothing.
        const control = plan.whatsappConfigId ? await campaignControl({ accountId, broadcastId, whatsappConfigId: plan.whatsappConfigId,
          retrying: scope === 'pending' ? 0 : plan.planned.length, timed, several: plan.several }) : null;
        // Without the check nobody's own hours would hold, and a person could be sent to from a number they were moved away from.
        if ((timed || several) && !control) throw new Error('Campaign check missing');
        const result = await deliverBroadcast(db, plan, {
          accountId,
          assertLease,
          headerMediaUrl:
            typeof job.payload.headerMediaUrl === 'string'
              ? job.payload.headerMediaUrl
              : undefined,
          attemptId: job.id,
          // Only intents Meta definitively refused (4xx, e.g. throttled) are re-sent;
          // an uncertain outcome still waits for reconciliation.
          retryRejected: true,
          shouldStop,
          deadline,
          // "Retry failed" opens the links itself: for as long as a pass of pending people may take, then in a next pass.
          linkDeadline: Date.now() + BROADCAST_PASS_BUDGET_MS,
          // One shared rate per sending number, whichever campaign, automation or worker sends.
          pace: (phoneNumberId) => paceBulkSend(accountId, phoneNumberId),
          ...(claimCost ? { claimCost } : {}),
          ...(control ? { control } : {}),
          parallel: parallelSends(),
          settle,
        });
        // It can send again, or something else than Meta's rate limit stopped it (tryAgainLater counts from the first failed try).
        if (timed && (result.sent > 0 || !result.throttled)) delete job.payload.notSending;
        // Meta's spam limit, a payment problem or an unavailable template: the campaign (and, for the
        // first two, the others on that number or WABA) pause with their reason; the rest stays pending.
        if (result.halted) {
          const reason = result.halted;
          await withTenant({ accountId, role: 'owner' }, (tx) => haltCampaigns(tx, accountId, {
            broadcastId, reason, whatsappConfigId: result.haltedNumber,
            // An A/B campaign is halted by one version's template.
            templateName: result.haltedTemplate?.name ?? plan.templateName,
            templateLanguage: result.haltedTemplate?.language ?? plan.templateLanguage,
          }), getWorkerPrisma());
          console.warn('[worker] broadcast paused by a Meta refusal', { broadcastId, reason });
          return;
        }
        // Paused by a member or a cost cap: the rest stays pending until Resume queues the next pass.
        if (result.stopped) {
          // A closed send window queues the rest for when it reopens; this request's retry is already applied.
          const { retryId: _retryApplied, ...rest } = job.payload;
          void _retryApplied;
          await afterStop(rest);
          // A "Retry failed" stopped by the check before each person (its number was disconnected): no other job would settle the campaign.
          if (scope !== 'pending') await settle(true);
          return;
        }
        // Backlog 79: the campaign goes on tomorrow.
        // The wake-up of a "Retry failed" that would have gone on with the pending people does so once it is done.
        const heldPayload = scope === 'failed' && remaining > 0 ? { ...job.payload, pendingAfter: true } : job.payload;
        if (result.dayFull && !several) return await waitForNextDay(result.dayFull, false, heldPayload);
        // Backlog 74: only the full numbers' people wait. The failed ones of this retry have their own job tomorrow; the pending
        // ones are left out by the next pass, which goes on with the others or waits when nobody else is left.
        if (result.dayFull && scope !== 'pending') await waitForNextDay(result.dayFull, await othersHaveRoom(accountId, broadcastId));
        if (result.throttled) {
          const next = result.sent > 0 ? 1 : throttles + 1;
          // Still throttled after about an hour with no progress: stop and leave the rest
          // pending, so the campaign shows as stalled and an agent can resume it.
          if (next > MAX_THROTTLE_RETRIES) {
            console.error('[worker] broadcast paused after repeated throttling', { broadcastId });
            // Stays 'sending' while recipients are pending (shown as stalled); otherwise settles.
            await settle();
            // The pending people who waited for this "Retry failed" still get their own pass.
            if (pendingAfter && !timed) await queuePendingPass();
            return;
          }
          // This request's retry generation is already applied: the follow-up pass must not
          // apply it again after a newer "Retry failed" request has run in the meantime.
          const { retryId: _applied, ...followUp } = job.payload;
          void _applied;
          await enqueueJob(
            'broadcast.dispatch',
            { ...followUp, scope, throttles: next },
            {
              tenantId: accountId,
              runAt: new Date(Date.now() + throttleDelayMs(next)),
              requeueCompleted: true,
              dedupeKey: `broadcast:${broadcastId}:throttled:${job.id}`,
            }
          );
          // The people who still wait for their time have their own job; the campaign shows it again.
          if (timed && scope === 'failed') await queueNextTime(accountId, broadcastId, job.payload, job.id);
          return;
        }
        // Out of time with recipients left in this plan, or more beyond the per-pass cap.
        // When everyone it reached is held for quiet hours, another pass now would only find the same people.
        // With people of a full number left, the next pass goes on with the others or waits for the next day (backlog 74).
        const pendingNext = !timed && (result.timedOut || remaining > 0 || pendingAfter || (scope === 'pending' && (result.dayFull || several?.full.length))) && (!result.guardHeldUntil || result.progressed);
        // "Retry failed" with links still to check: those people only, so nobody just refused is tried again. The pass of
        // pending people waits for the last links pass, or it would settle the campaign before those people were sent to.
        if (result.linksLeft?.length) {
          const { retryId: _applied, ...rest } = job.payload;
          void _applied;
          await enqueueJob('broadcast.dispatch', { ...rest, scope, throttles: 0, recipientIds: result.linksLeft,
            ...(pendingNext ? { pendingAfter: true } : {}) }, {
            tenantId: accountId,
            runAt: nextPassAt(),
            requeueCompleted: true,
            dedupeKey: `broadcast:${broadcastId}:links:${job.id}`,
          });
        } else if (pendingNext) await queuePendingPass();
        if (timed && scope === 'pending' && result.guardHeldTimes) await moveHeld(accountId, broadcastId, timed, result.guardHeldTimes);
        // ie-a: people held for quiet hours get one pass when the first of them may be sent to.
        else if (result.guardHeldUntil) {
          const { pendingAfter: _queued, ...payload } = job.payload;
          void _queued;
          await queueCampaignWakeUp({ accountId, broadcastId, scope, payload: pendingNext ? payload : heldPayload, jobId: job.id,
            until: result.guardHeldUntil, held: result.guardHeld ?? [] });
        }
        // Every pass of such a campaign ends with a job for whoever is next, or nobody waits any more.
        if (timed) await queueNextTime(accountId, broadcastId, job.payload, job.id, undefined, several?.full);
      } catch (error) {
        if (
          error instanceof BroadcastError &&
          error.code === 'nothing_to_resume'
        ) {
          await settle();
          // A links pass whose people were all handled meanwhile still hands over to the pending people.
          // A minute later: nobody of this pass could be sent to, so the next one must not follow at once for ever.
          if (timed) await queueNextTime(accountId, broadcastId, job.payload, job.id, 60_000);
          // Nobody left on the numbers with room (all opted out, say), but people wait on a full one: the next pass waits for the next day.
          else if (pendingAfter || (scope === 'pending' && several?.full.length)) await queuePendingPass();
          return;
        }
        if (
          error instanceof BroadcastError &&
          error.code === NUMBER_DISCONNECTED_REASON
        ) {
          // Held, not failed: its number was disconnected. Planning failed before the
          // start claim, so the status is unchanged and no recipient was touched; no
          // retry is burnt and nothing moves to another number. Resume once reconnected.
          console.warn('[worker] broadcast held', { broadcastId, reason: NUMBER_DISCONNECTED_REASON });
          // Except for a later pass of "Retry failed": the campaign is sending already, and nobody else would settle it.
          if (scope !== 'pending') await settle(true);
          return;
        }
        // The queue tries a failed job again, but never one with an unclear send.
        failed = !(error instanceof Error && error.name === 'UncertainDispatchError');
        // A pass of "Retry failed" that will not run again leaves nobody to go on with the pending people who waited for it, or to
        // settle the campaign. The error itself still counts.
        if (scope !== 'pending' && (!failed || job.attempts >= job.max_attempts)) {
          const notDone = (step: string) => (e: unknown) => console.error('[worker] broadcast retry ended without its last step',
            { broadcastId, step, error: e instanceof Error ? e.name : 'unknown' });
          if (pendingAfter && !timed) await queuePendingPass().catch(notDone('pending_pass'));
          await settle(true).catch(notDone('settle'));
        }
        throw error;
      } finally {
        // Also when it ended without settling the campaign: the next pass may end before this job is closed. Without the mark it only waits.
        if (scope !== 'pending' && !failed) await markWorkDone(accountId, job).catch(() => {});
        await unlockBroadcastDelivery(accountId, broadcastId, lock);
        // Whatever ended this pass (number disconnected, Meta's rate limit, a stop), people who still wait keep one job. A failed one is tried again.
        if (timed && !failed) await tryAgainLater(accountId, broadcastId, job.payload, job.id);
      }
    } else if (job.type === 'broadcast.ab_decide') {
      await (await import('@/lib/broadcasts/ab-winner')).decideAbWinner(accountId, uuid(job.payload.broadcastId), job.id);
    } else if (job.type === 'automation.trigger') {
      await executeScheduledOccurrence(
        db,
        accountId,
        uuid(job.payload.automationId),
        String(job.payload.slot),
        job.payload.contactId === undefined
          ? undefined
          : uuid(job.payload.contactId),
        assertLease
      );
    } else if (job.type === 'automation.resume') {
      const id = uuid(job.payload.pendingId);
      const { data: pending, error } = await db
        .from('automation_pending_executions')
        .select('*')
        .eq('id', id)
        .single();
      if (error) throw new Error('Could not load pending automation');
      if (!pending || !['pending', 'running'].includes(pending.status)) return;
      // Gated on the status: a row the contacts consent trigger expired since the read stays expired.
      const update = await db
        .from('automation_pending_executions')
        .update({ status: 'running' })
        .eq('id', id)
        .in('status', ['pending', 'running'])
        .select('id');
      if (update.error) throw new Error('Could not claim pending automation');
      if (!update.data?.length) return;
      await resumePendingExecution(pending);
    } else if (job.type === 'automation.schedule') {
      await expireAwaitingReplies();
      const { data: schedules, error: scheduleError } = await db
        .from('automations')
        .select('id,user_id,name,trigger_config,created_at')
        .eq('trigger_type', 'time_based')
        .eq('is_active', true);
      if (scheduleError) throw new Error('Automation schedule lookup failed');
      // Every minute this pass covers: the payload's minute, plus any the scheduler caught up.
      const { from, to } = payloadRange(job.payload);
      const current = to.toISOString();
      // One automation's failure must not cost the others their occurrence,
      // nor the wait-step resumes and flow sweep below.
      let retryable: unknown = null;
      for (const automation of schedules ?? []) {
        const config = automation.trigger_config ?? {};
        if (typeof config.schedule !== 'string') continue;
        // A caught-up minute from before the automation existed never fires it; the payload's own
        // minute is evaluated as before.
        const created = Date.parse(automation.created_at ?? '');
        const createdMinute = Number.isNaN(created) ? 0 : Math.floor(created / 60_000) * 60_000;
        const slots = scheduledSlotsBetween(
          config.schedule,
          config.timezone || process.env.AUTOMATION_TIMEZONE || 'UTC',
          from,
          to
        ).filter((slot) => slot === current || Date.parse(slot) >= createdMinute);
        for (const slot of slots) {
          try {
            await queueScheduledOccurrence(db, accountId, automation, slot, assertLease);
          } catch (error) {
            if (error instanceof ScheduledAudienceError)
              await recordSkippedOccurrence(db, accountId, automation, slot, error.message);
            else {
              // Transient: the job retries this range; queued triggers dedupe per contact and slot.
              console.error('[automations] scheduled occurrence failed', { automationId: automation.id });
              retryable ??= error;
            }
          }
        }
      }
      const { data: due, error } = await db
        .from('automation_pending_executions')
        .select('id')
        .eq('status', 'pending')
        .lte('run_at', new Date().toISOString())
        .limit(100);
      if (error) throw new Error('Scheduling read failed');
      for (const row of due ?? [])
        await enqueueJob(
          'automation.resume',
          { pendingId: row.id },
          { tenantId: accountId, dedupeKey: `automation:${row.id}` }
        );
      // P3 row 10 (Rules into Flows): schedule flows for the same minutes (nothing while the flag is off).
      try {
        await (await import('@/lib/flows/schedule-start')).queueFlowScheduleSlots(accountId, from, to, assertLease);
      } catch (error) {
        console.error('[flows] scheduled flow occurrence failed', { accountId });
        retryable ??= error;
      }
      await sweepFlows(db, accountId);
      if (retryable) throw retryable;
    } else if (job.type === 'flow.sweep') await sweepFlows(db, accountId);
    else if (job.type === 'flow.timer') {
      const { nodeKey, seq, kind } = job.payload;
      if (typeof nodeKey !== 'string' || !Number.isInteger(seq) || (kind !== 'delay' && kind !== 'timeout'))
        throw new Error('Invalid flow timer contract');
      await handleFlowTimer({ accountId, runId: uuid(job.payload.runId), nodeKey, seq: seq as number, kind });
    }
    else if (job.type === 'flow.replay') {
      // A member-approved replay of a failed run's node (queued with the run's seq bump); stale replays are no-ops.
      const { seq, nodeKey } = job.payload;
      if ((job.payload.accountId !== undefined && job.payload.accountId !== accountId)
        || (seq !== undefined && !Number.isSafeInteger(seq)) || (nodeKey !== undefined && typeof nodeKey !== 'string'))
        throw new Error('Invalid flow replay contract');
      await handleFlowReplay({ accountId, runId: uuid(job.payload.runId), seq: seq as number | undefined, nodeKey: nodeKey as string | undefined });
    }
    else if (job.type === 'flow.contact_event')
      // P3 row 10a: a tag removal, field change or assignment for the workspace's event flows (nothing while the flag is off).
      await (await import('@/lib/flows/contact-event-start')).handleFlowContactEvent(accountId, job.payload);
    else if (job.type === 'flow.date_sweep')
      // P3 row 10a: today's contact_date matches, recorded and queued in one transaction.
      await (await import('@/lib/flows/contact-event-start')).handleFlowDateSweep(accountId);
    else if (job.type === 'flow.schedule_start')
      // P3 row 10: one scheduled flow start; the occurrence is the start key, so a retry finds its run.
      await (await import('@/lib/flows/schedule-start')).handleFlowScheduleStart(accountId, job.payload);
    else if (job.type === 'flow.date_start')
      // P3 row 10a: one date flow start; the occurrence is the start key, so a retry finds its run.
      await (await import('@/lib/flows/contact-event-start')).handleFlowDateStart(accountId, job.payload);
    else if (job.type === 'webhook.delivery')
      await deliverQueuedWebhook(db, accountId, job.payload, job.attempts, job.attempts >= job.max_attempts);
    else if (job.type === HEALTH_SYNC_JOB)
      // Meta failures are recorded on the number and retried next cycle, not thrown.
      await syncNumberHealth({ accountId, configId: uuid(job.payload.configId) });
    else if (job.type === 'whatsapp.template_sync')
      // Meta failures are logged as a category and retried tomorrow, not thrown.
      await (await import('@/lib/whatsapp/template-sync-job')).runScheduledTemplateSync(accountId);
    else if (job.type === 'whatsapp.coexistence_sync')
      // Batch 7: each one-time Meta request is an outbound intent on the number; an unclear outcome is never resent.
      await (await import('@/lib/whatsapp/coexistence-sync')).runCoexistenceSync(accountId, job.payload, assertLease);
    else if (job.type === 'whatsapp.message_cost_sync') {
      // A Meta error skips that WABA until tomorrow (logged as a category); a database error retries the job.
      await (await import('@/lib/whatsapp/message-cost-sync')).runMessageCostSync(accountId);
      // v1.3-e: the month's mark and the notification commit together, so a retried job notifies once.
      // An error here retries the whole job, which reads Meta's figures again (the sync is idempotent).
      await (await import('@/lib/billing/usage-alert-settings')).runSpendAlert(accountId);
      // Backlog 321: figures by number and one older month, after the alert so they cannot delay it.
      if (whatsappSpendReportEnabled()) await (await import('@/lib/whatsapp/spend-sync')).syncSpendHistory(accountId);
    }
    else if (job.type === 'whatsapp.calls_sweep')
      // v2.0-a: ringing calls older than 90 s become missed (idempotent).
      await (await import('@/lib/whatsapp/calling/sweep')).runCallsSweep(accountId);
    else if (job.type === 'whatsapp.call_permission_request')
      // v2.0-c: asks once per missed call; an unclear result is never sent again.
      await (await import('@/lib/whatsapp/calling/permission-job')).runAutoPermissionRequest(accountId, uuid(job.payload.callId));
    else if (job.type === 'whatsapp.call_orphan_terminate')
      // v2.0-c: asks Meta once; an unclear result is never sent again.
      await (await import('@/lib/whatsapp/calling/orphan-call')).runOrphanTerminate(accountId, uuid(job.payload.callId));
    else if (job.type === 'whatsapp.call_hours_reject')
      // left-a: asks Meta once to decline; an unclear result is never sent again.
      await (await import('@/lib/whatsapp/calling/hours-reject')).runHoursReject(accountId, uuid(job.payload.callId));
    else if (job.type === 'whatsapp.missed_call_message')
      // left-a: sent at most once per call; an unclear result waits in Needs review.
      await (await import('@/lib/whatsapp/calling/missed-call-message')).runMissedCallMessage(accountId, uuid(job.payload.callId));
    else if (job.type === 'whatsapp.call_recording_finalize')
      // v2.0-e: safe to run again; runs whatever the switch says, so stored chunks always settle.
      await (await import('@/lib/calls/recordings')).finalizeRecording(accountId, uuid(job.payload.recordingId));
    else if (job.type === 'whatsapp.call_recording_notice')
      // v2.0-e: sent once through an outbound intent; an unclear result is never sent again on its own.
      await (await import('@/lib/calls/recordings')).sendRecordingNotice(accountId, uuid(job.payload.recordingId));
    else if (job.type === 'whatsapp.call_transcribe')
      // v2.0-e2: writes out one call recording; stores only whatsapp_call_transcripts, never sends.
      await (await import('@/lib/calls/transcripts')).handleCallTranscribeJob(accountId,
        { recordingId: uuid(job.payload.recordingId), request: job.payload.request }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'ai.call_details')
      // v3.4-b: fills empty contact fields from that text and stores suggestions; safe to run again, sends nothing.
      await (await import('@/lib/ai/call-details')).handleCallDetailsJob(accountId,
        { recordingId: uuid(job.payload.recordingId), request: job.payload.request }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'whatsapp.revoked_media_delete')
      // v1.1-r: the stored file of a message the customer deleted.
      await (await import('@/lib/whatsapp/message-revoke')).handleRevokedMediaJob(accountId, job.payload);
    else if (job.type === 'whatsapp.message_revoke_retry')
      // v1.1-r: a delete notice that came before its message.
      await (await import('@/lib/whatsapp/message-revoke')).handleRevokeRetryJob(accountId, job.payload, job.attempts >= job.max_attempts);
    else if (job.type === 'inbox.message_edit_retry')
      // A04: a message edit that came before its message.
      await (await import('@/lib/inbox/message-edit')).handleMessageEditRetryJob(accountId, job.payload, job.attempts >= job.max_attempts);
    else if (job.type === 'whatsapp.mark_read')
      // v1.3-q: blue ticks; marking a message as read twice changes nothing, so a retry is safe.
      await (await import('@/lib/whatsapp/read-receipts')).handleMarkReadJob(accountId, job.payload);
    else if (job.type === 'whatsapp.block_user')
      // spam-a: one call to Meta per request; an unclear answer is stored for an admin, never tried again.
      await (await import('@/lib/whatsapp/user-block')).handleWhatsAppBlockJob(accountId, job.payload);
    else if (job.type === 'whatsapp.phone_app_inactivity')
      // v1.1-e: day 10, 12 and 13 alerts, once per silent period (dedupe keys).
      await (await import('@/lib/whatsapp/phone-app-inactivity')).runPhoneAppInactivity(accountId);
    else if (job.type === 'automations.failure_summary')
      // v1.3-d: one notification per member and local day (dedupe key).
      await (await import('@/lib/automations/failure-summary')).runFailureSummary(accountId);
    else if (job.type === 'automations.health_scan')
      // v1.5-k: reads only, and writes the day's one result row.
      await (await import('@/lib/automations/doctor/scan')).runHealthScan(accountId);
    else if (job.type === 'whatsapp.phone_app_email') {
      // fix-c: retired; the instant alert email replaced it. A job left by an older release ends here and sends nothing.
    }
    else if (job.type === COMMERCE_EVENT_JOB)
      // One template send per store event; an ambiguous outcome waits for reconciliation.
      await handleCommerceEventJob(accountId, job.payload, job.id);
    else if (job.type === 'tasks.reminders_due')
      // v1.3-h: each due reminder is stamped and notified in one transaction.
      await (await import('@/lib/tasks/reminders')).runTaskReminders(accountId);
    else if (job.type === 'tickets.due_sweep')
      // v2.2-e: each ticket is marked and its alert created in one transaction.
      await (await import('@/lib/customer-tickets/due')).runTicketDueSweep(accountId);
    else if (job.type === 'tickets.event')
      // v2.2-e: outbound webhooks of one ticket change, queued once (dispatchOnce).
      await (await import('@/lib/customer-tickets/webhook-events')).handleTicketEventJob(accountId, job.payload);
    else if (job.type === 'tickets.solved_message')
      // v2.2-e: at most one message per ticket and status change; an unclear outcome waits for a person.
      await (await import('@/lib/customer-tickets/solved-message')).runTicketSolvedMessage(accountId, job.payload);
    else if (job.type === 'deals.closing_reminders')
      // v1.3-i: one task per deal and close date (unique index); tasks.reminders_due notifies.
      await (await import('@/lib/tasks/deal-closing')).runDealClosingReminders(accountId);
    else if (isInboxJob(job.type))
      // SLA breach alerts, auto-resolve, unanswered-conversation reassignment and the one
      // reminder about an AI handoff nobody took (inbox.handoff_reminder, v1.1-d), and the holding
      // reply to a customer who waits (inbox.wait_reply, A04): at most one, an unclear one is never repeated.
      await handleInboxJob(accountId, job.type, job.payload);
    else if (job.type === 'commerce.catalog_sync') await (await import('@/lib/commerce/catalog-sync')).handleCatalogSyncJob(accountId, job.payload);
    else if (job.type === 'commerce.product_import')
      // A queued product CSV import, applied in chunks as the admin who uploaded it (resumable by SKU).
      await (await import('@/lib/commerce/catalogue/product-csv-import')).handleProductImportJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts }, assertLease);
    else if (job.type === 'commerce.platform_import')
      // A queued import from a connected Shopify or WooCommerce store, a page at a time with a saved checkpoint (resumable by SKU).
      await (await import('@/lib/commerce/catalogue/platform-import-job')).handlePlatformImportJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts }, assertLease);
    else if (job.type === 'shopify.cancel_check')
      // Reads whether Shopify cancelled an order an admin asked it to cancel. Never cancels.
      await (await import('@/lib/integrations/shopify/order-cancel')).runShopifyCancelCheck(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'shopify.refund_sync')
      // fix-g: the refunded total of one saved store order, asked from Shopify; safe to repeat, sends nothing to the buyer.
      await (await import('@/lib/integrations/shopify/refunds')).runShopifyRefundSync(accountId, job.payload);
    else if (job.type === 'shopify.resubscribe')
      await (await import('@/lib/integrations/shopify/resubscribe')).runShopifyResubscribe(accountId, job.payload);
    else if (job.type === 'shopify.token_upkeep')
      await (await import('@/lib/integrations/shopify/token-upkeep')).runShopifyTokenUpkeep(accountId);
    else if (job.type === 'commerce.catalog_push')
      // Price and availability of linked variants to the Meta catalogue (queued by stock / price triggers and after each sync).
      await (await import('@/lib/commerce/catalog-push')).handleCatalogPushJob(accountId);
    else if (job.type === 'commerce.rfm_refresh')
      // v1.4-i: scores every buyer again; safe to repeat, sends nothing.
      await (await import('@/lib/commerce/rfm')).runRfmRefresh(accountId);
    else if (job.type === 'commerce.rfm_refresh_contact')
      // v1.4-i: one buyer, queued by the trigger on orders.
      await (await import('@/lib/commerce/rfm')).runRfmContactRefresh(accountId, job.payload);
    else if (job.type === 'commerce.meta_catalogue_sync')
      // Whole products to the Meta catalogue for workspaces that opted in; an unknown CREATE outcome waits for an admin's reconcile.
      await (await import('@/lib/commerce/catalogue/meta-sync-job')).handleMetaCatalogueSyncJob(accountId, job.payload);
    else if (job.type === NOTIFICATION_DIGEST_JOB)
      // Entries are claimed before sending; only a provably undelivered email is retried.
      await sendNotificationDigest(accountId);
    else if (job.type === 'inbox.notification_instant_email')
      // v1.3-a: entries are claimed before sending; only a provably undelivered email is retried.
      await (await import('@/lib/notifications/instant-email')).sendInstantAlertEmails(accountId);
    else if (job.type === 'auth.device_alert_email')
      // v1.4-p: the device is claimed before sending; only a provably undelivered email is retried.
      await (await import('@/lib/auth/device-trust')).sendDeviceAlertEmail(accountId, job.payload);
    else if (job.type === 'inbox.notification_push')
      // Entries are claimed before sending, so a retried job never wakes a device twice for one entry.
      await (await import('@/lib/notifications/push-delivery')).sendNotificationPushes(accountId);
    else if (job.type === 'inbox.assignment_alert')
      // A03 (236): email and push for an assignment, 30 s after it (ids only); the queue entries' dedupe key makes a retry a no-op.
      await (await import('@/lib/notifications/assignment-alert')).runAssignmentAlert(accountId, job.payload);
    else if (job.type === 'payments.razorpay_event')
      // One verified Razorpay delivery: link status; a paid link is settled only after an authoritative fetch.
      await (await import('@/lib/payments/links')).handlePaymentEventJob(accountId, job.payload);
    else if (job.type === 'payments.payu_event')
      // v1.5-h: one verified PayU delivery; the link is re-read from PayU and a paid one settled only after that fetch.
      await (await import('@/lib/payments/payu-events')).handlePayuEventJob(accountId, job.payload);
    else if (job.type === 'payments.failed_check')
      // Backlog 348: a failed payment attempt, ten minutes later: payment.failed only when the link is still unpaid, once per link.
      await (await import('@/lib/payments/payment-failed')).handleFailedPaymentJob(accountId, job.payload);
    else if (job.type === 'payments.cancel_link')
      // Cancels the Razorpay link a flow run left unpaid when it ended (queued by the flow_runs trigger).
      await (await import('@/lib/payments/links')).handleCancelLinkJob(accountId, job.payload);
    else if (job.type === 'billing.lifecycle_sweep')
      await (await import('@/lib/billing/subscriptions')).runLifecycleSweep(accountId);
    else if (job.type === 'billing.enforce_plan_limits')
      // A workspace moved to new plan terms: archive what no longer fits, never delete (idempotent).
      await (await import('@/lib/billing/downgrade')).enforcePlanLimits(accountId);
    else if (job.type === 'billing.email')
      await (await import('@/lib/billing/billing-notify')).sendBillingEmail(accountId, job.payload);
    else if (job.type === 'ai.crawl_source')
      // One time-boxed slice of a knowledge-source crawl or re-index; queues its own continuation.
      await (await import('@/lib/ai/knowledge-sources')).handleCrawlSourceJob(accountId, job.payload);
    else if (job.type === 'ai.embedding_reindex')
      // A few documents re-embedded with the platform's new embedding model; queues its next slice (idempotent per document and model).
      await (await import('@/lib/ai/embedding-reindex')).handleEmbeddingReindexJob(accountId, job.payload);
    else if (job.type === 'analytics.report' || job.type === 'analytics.report_sweep')
      // Builds one CSV or PDF report into private storage, or expires old report files.
      await (await import('@/lib/analytics/reports')).handleReportJob(accountId, job.type, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'inbox.chat_export' || job.type === 'inbox.chat_export_sweep')
      // Builds one chat export as the member who asked, or deletes chat export files past their 24 hours.
      await (await import('@/lib/jobs/chat-export')).handleChatExportJob(accountId, job.type, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'analytics.report_schedules')
      // Due report schedules: rechecks the creator, inserts one run per period (idempotent) and queues its build.
      await (await import('@/lib/analytics/report-schedules')).runReportSchedules(accountId);
    else if (job.type === 'commerce.prepare_whatsapp_order')
      // Reprice a WhatsApp cart from the Bodhinox catalogue and send its checkout link once, or (340) a link to the same cart in Shopify.
      await (await import('@/lib/commerce/checkout')).prepareWhatsAppOrderJob(accountId, { orderId: uuid(job.payload.orderId) },
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'commerce.create_checkout_link')
      // The placed order's payment link (skipped unless still awaiting payment without a live link).
      await (await import('@/lib/commerce/checkout')).createCheckoutLinkJob(accountId,
        { orderId: uuid(job.payload.orderId), attempt: counter(job.payload.attempt), ...(job.payload.replacesPayInChat === true ? { replacesPayInChat: true } : {}) });
    else if (job.type === 'commerce.reservation_expiry')
      // Release the stock and coupon of an unpaid order whose hold ended, then cancel its link.
      await (await import('@/lib/commerce/checkout')).expireReservation(accountId,
        { orderId: uuid(job.payload.orderId), attempt: counter(job.payload.attempt) });
    else if (job.type === 'commerce.issue_receipt')
      // A payment's receipt, or (orderId) the receipt of an order paid in full with store credit and points.
      await (await import('@/lib/commerce/documents')).handleIssueReceiptJob(accountId,
        job.payload.orderId !== undefined ? { orderId: uuid(job.payload.orderId) } : { paymentId: uuid(job.payload.paymentId) });
    else if (job.type === 'commerce.issue_credit_note')
      await (await import('@/lib/commerce/documents')).handleIssueCreditNoteJob(accountId, { refundId: uuid(job.payload.refundId) });
    else if (job.type === 'commerce.order_followup') {
      // Every kind the follow-up module declares (Phase 9 adds repeat_purchase there).
      const followup = await import('@/lib/commerce/order-followup');
      const kind = job.payload.kind;
      if (typeof kind !== 'string' || !(followup.ORDER_FOLLOWUP_KINDS as readonly string[]).includes(kind))
        throw new Error('Invalid order follow-up kind');
      await followup.handleOrderFollowupJob(accountId,
        { orderId: uuid(job.payload.orderId), kind: kind as (typeof followup.ORDER_FOLLOWUP_KINDS)[number] },
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    }
    else if (job.type === 'commerce.abandoned_cart') {
      // The reminder (or one step of the series) for a shop session that filled its cart and never ordered; the handler re-checks everything and records why it skipped.
      const step = job.payload.step ?? 1;
      if (step !== 1 && step !== 2 && step !== 3) throw new Error('Invalid cart reminder step');
      await (await import('@/lib/commerce/cart-followup-jobs')).handleAbandonedCartJob(accountId,
        { sessionId: uuid(job.payload.sessionId), step, confirmed: job.payload.confirmed === true });
    }
    else if (job.type === 'commerce.cod_confirm')
      // The COD confirmation buttons for a placed order; an uncertain send is recorded for staff, never repeated.
      await (await import('@/lib/commerce/cart-followup-jobs')).handleCodConfirmJob(accountId,
        { orderId: uuid(job.payload.orderId) }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'commerce.cod_prepaid_offer')
      // ie-f: the pay-now offer for a cash-on-delivery order; its row, link and intent make a retry safe.
      await (await import('@/lib/commerce/cod-prepaid-offer')).handleCodPrepaidOfferJob(accountId,
        { orderId: uuid(job.payload.orderId) }, { jobId: job.id, attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'commerce.store_cod_answer')
      // v1.4-d: the buyer's answer, written to their WooCommerce order through our plugin; safe to repeat, so a failure is tried again.
      await (await import('@/lib/integrations/woocommerce/cod-writeback')).handleStoreCodAnswerJob(accountId,
        { orderId: uuid(job.payload.orderId) }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'commerce.cod_followup') {
      // v3.1-f: an unanswered cash-on-delivery question: its one reminder, then the tag and the cancel the workspace chose.
      const step = job.payload.step;
      if (step !== 'reminder' && step !== 'final') throw new Error('Invalid COD follow-up step');
      await (await import('@/lib/commerce/cod-followup')).handleCodFollowupJob(accountId,
        { orderId: uuid(job.payload.orderId), step }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    }
    else if (job.type === 'commerce.store_cod_cancel')
      // v3.1-f: asks a WooCommerce store to cancel an unconfirmed order; the plugin applies it once, so a failure is tried again.
      await (await import('@/lib/integrations/woocommerce/cod-writeback')).handleStoreCodCancelJob(accountId,
        { orderId: uuid(job.payload.orderId) }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'commerce.back_in_stock')
      // A variant came back in stock: message the buyers who asked and claimed it on WhatsApp (once each, 200 per run).
      await (await import('@/lib/commerce/stock-alert-jobs')).handleBackInStockJob(accountId,
        { variantId: uuid(job.payload.variantId), ...(job.payload.afterId ? { afterId: uuid(job.payload.afterId) } : {}) });
    else if (job.type === 'commerce.price_drop') {
      // A wishlisted variant's price fell: nudge the contacts who saved it (consent, window and template rules inside; once per drop).
      const { fromMinor, toMinor, key } = job.payload;
      if (!Number.isSafeInteger(fromMinor) || !Number.isSafeInteger(toMinor) || typeof key !== 'string' || key.length > 250)
        throw new Error('Invalid price drop');
      await (await import('@/lib/commerce/price-drop-jobs')).handlePriceDropJob(accountId, {
        variantId: uuid(job.payload.variantId), fromMinor: fromMinor as number, toMinor: toMinor as number, key,
        ...(job.payload.afterId ? { afterId: uuid(job.payload.afterId) } : {}),
      });
    }
    else if (job.type === 'commerce.browse_reminder') {
      // A signed-in shop buyer looked at products: one reminder, if every check still allows it (v1.4-b; once per contact and day).
      const contactId = uuid(job.payload.contactId), { key } = job.payload;
      if (typeof key !== 'string' || !/^[0-9a-f-]{36}:\d{8}$/.test(key) || !key.startsWith(`${contactId}:`)) throw new Error('Invalid browse reminder');
      await (await import('@/lib/commerce/browse-reminder-jobs')).handleBrowseReminderJob(accountId, { contactId, key });
    }
    else if (job.type === 'web_forms.reminder')
      // v2.4-f: one "finish your form" reminder for a draft opened from a personal flow link (WEB_FORMS_ENABLED).
      await (await import('@/lib/web-forms/reminder-jobs')).handleWebFormReminderJob(accountId, { draftId: uuid(job.payload.draftId) });
    else if (job.type === 'web_forms.save_to')
      // v2.4-f: a finished personal-link web form's save_to fields on the contact (queued with the finish; idempotent).
      await (await import('@/lib/web-forms/drafts')).handleWebFormSaveToJob(accountId, { draftId: uuid(job.payload.draftId) });
    else if (job.type === 'commerce.winback_scan')
      // Buyers whose last order just became N days old: queues one win-back each (v1.4-j).
      await (await import('@/lib/commerce/winback')).runWinbackScan(accountId);
    else if (job.type === 'commerce.winback')
      // One win-back message, if every check still allows it; once per last order, an uncertain send is recorded, never repeated.
      await (await import('@/lib/commerce/winback')).handleWinbackJob(accountId,
        { orderId: uuid(job.payload.orderId), confirmed: job.payload.confirmed === true });
    else if (job.type === 'commerce.product_pairs')
      // Backlog 357: which products paid orders hold together, counted again from the last 180 days.
      await (await import('@/lib/commerce/product-picks')).runProductPairs(accountId);
    else if (job.type === 'commerce.product_pick_scan') {
      // Customers who may get a message with a recommended product: queues one job each (backlog 357).
      const { day } = job.payload;
      if (typeof day !== 'string' || !/^\d{8}$/.test(day)) throw new Error('Invalid product pick scan');
      await (await import('@/lib/commerce/product-pick-message')).runPickScan(accountId, day);
    }
    else if (job.type === 'commerce.product_pick') {
      // One such message, if every check still allows it; an uncertain send is recorded, never repeated.
      const contactId = uuid(job.payload.contactId), { key } = job.payload;
      if (typeof key !== 'string' || !/^[0-9a-f-]{36}:\d{8}$/.test(key) || !key.startsWith(`${contactId}:`)) throw new Error('Invalid product pick');
      await (await import('@/lib/commerce/product-pick-message')).handlePickJob(accountId,
        { contactId, key, confirmed: job.payload.confirmed === true }, job.id);
    }
    else if (job.type === 'shop.email_send')
      // One recipient of a shop email campaign: consent re-checked, sent once through an outbound intent; an uncertain send is shown, never repeated.
      await (await import('@/lib/commerce/email-jobs')).handleEmailSendJob(accountId, { campaignId: uuid(job.payload.campaignId), contactId: uuid(job.payload.contactId) });
    else if (job.type === 'shop.order_email')
      // The one confirmation email of a shop order (only when the shop turned it on and the buyer has an address).
      await (await import('@/lib/commerce/email-jobs')).handleOrderEmailJob(accountId, { orderId: uuid(job.payload.orderId) });
    else if (job.type === 'shop.referral_reward')
      // Settle a referral once the order is paid and the hold has passed: store credit for a customer's code, a commission figure for an affiliate's.
      await (await import('@/lib/commerce/referrals')).handleReferralRewardJob(accountId, { orderId: uuid(job.payload.orderId) });
    else if (job.type === 'shop.theme_plan') {
      // A planned shop design goes live, or the one before it comes back; the plan's status under its lock makes a repeat do nothing.
      const { step } = job.payload;
      if (step !== 'publish' && step !== 'revert') throw new Error('Invalid theme plan step');
      await (await import('@/lib/commerce/shop-publish-plans')).handleThemePlanJob(accountId, { planId: uuid(job.payload.planId), step });
    }
    else if (job.type === 'commerce.link_page_grid')
      // v2.4-e2: one GET of the link page's Instagram posts into its 12-tile cache (LINK_PAGE_V2_ENABLED); safe to repeat, sends nothing.
      await (await import('@/lib/commerce/link-page-grid')).refreshLinkPageGrid(accountId);
    else if (job.type === 'shop.domain_verify') {
      // v1.4-f: looks for the TXT record of a claimed or proven shop address (DNS only) and queues its own next check; safe to repeat, sends nothing.
      const attempt = job.payload.attempt;
      if (!Number.isInteger(attempt) || (attempt as number) < 0 || (attempt as number) > 200) throw new Error('Invalid job counter');
      await (await import('@/lib/commerce/shop-domains')).handleShopDomainVerifyJob(accountId,
        { domainId: uuid(job.payload.domainId), attempt: attempt as number, manual: job.payload.manual === true });
    }
    else if (job.type === 'commerce.review_request')
      // Ask the buyer to rate the order's main product some days after delivery; an uncertain send is recorded for staff, never repeated.
      await (await import('@/lib/commerce/review-jobs')).handleReviewRequestJob(accountId,
        { orderId: uuid(job.payload.orderId), ...(typeof job.payload.shippedAt === 'string' && { shippedAt: job.payload.shippedAt }) },
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'appointments.meeting_sync')
      // Zoom meeting create/update/delete for one appointment version; claimed, an ambiguous create is reconciled, never repeated.
      await (await import('@/lib/meetings/sync')).handleMeetingSyncJob(accountId,
        { appointmentId: uuid(job.payload.appointmentId), version: positive(job.payload.version) },
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'appointments.calendar_sync')
      // The Google Calendar event of one appointment: its id is fixed in advance, so a repeat never makes a second event.
      await (await import('@/lib/integrations/google-calendar/sync')).handleCalendarSyncJob(accountId,
        { appointmentId: uuid(job.payload.appointmentId), version: positive(job.payload.version), unchecked: job.payload.unchecked === true,
          sweep: job.payload.sweep === true, late: Number(job.payload.late) || 0,
          ...(job.payload.reassigned === true && { reassigned: true }) },
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'appointments.service_links')
      // A service changed between Google Meet and its own link: coming bookings without a link get one; a repeat finds only what is missing.
      await (await import('@/lib/integrations/google-calendar/meet')).handleServiceLinksJob(accountId,
        { serviceId: uuid(job.payload.serviceId), change: uuid(job.payload.change) });
    else if (job.type === 'meetings.zoom_event')
      // One verified, minimised Zoom event: attendance evidence only, never an appointment status.
      await (await import('@/lib/meetings/attendance')).handleZoomEventJob(accountId, job.payload);
    else if (job.type === 'commerce.create_shipment')
      // Staff-requested Shiprocket shipment (spends the wallet); claimed, an ambiguous create or AWB is reconciled, never repeated.
      await (await import('@/lib/fulfilment/shipments')).handleCreateShipmentJob(accountId,
        { shipmentId: uuid(job.payload.shipmentId) }, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'commerce.shipment_track')
      // Re-fetches tracking with the workspace's own token; only re-fetched data changes state.
      await (await import('@/lib/fulfilment/tracking-job')).handleShipmentTrackJob(accountId, { shipmentId: uuid(job.payload.shipmentId) });
    else if (job.type === 'fulfilment.sweep')
      await (await import('@/lib/fulfilment/sweep')).runFulfilmentSweep(accountId);
    else if (job.type === 'payments.refund')
      // One refund send, claimed requested -> sending first; an ambiguous outcome is reconciled, never re-sent.
      await (await import('@/lib/payments/refunds')).handleRefundJob(accountId,
        { refundId: uuid(job.payload.refundId), attempt: counter(job.payload.attempt) });
    else if (job.type === 'payments.link_reminder')
      // ie-f: a reminder for an unpaid payment link; the link is read again directly before the send.
      await (await import('@/lib/payments/link-reminders')).handleLinkReminderJob(accountId,
        { reminderId: uuid(job.payload.reminderId) }, { jobId: job.id, attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'payments.reconcile_sweep')
      await (await import('@/lib/payments/reconcile-sweep')).runReconcileSweep(accountId);
    else if (job.type === 'payments.whatsapp_pay_event')
      // A WhatsApp Pay payment status: proven with Meta's lookup and the tenant's Razorpay keys before anything settles.
      await (await import('@/lib/payments/whatsapp-pay/events')).handleWaPayEventJob(accountId, job.payload);
    else if (job.type === 'payments.whatsapp_pay_order_status')
      await (await import('@/lib/payments/whatsapp-pay/order-status')).handlePayOrderStatusJob(accountId, job.payload);
    else if (job.type === 'payments.whatsapp_pay_cancel')
      await (await import('@/lib/payments/whatsapp-pay/system')).handlePayCancelJob(accountId, job.payload);
    else if (job.type === 'appointments.payment_link')
      // A paid public hold's payment link (created and sent once); confirmation waits for settlement.
      await (await import('@/lib/appointments/paid')).handleAppointmentPaymentLinkJob(accountId,
        { appointmentId: uuid(job.payload.appointmentId), version: counter(job.payload.version) },
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (isAppointmentJobType(job.type))
      // Reminders, customer notices, staff/automation/webhook fan-out, hold expiry and follow-up.
      // Each re-checks the appointment version, so a superseded job is a no-op.
      await (await import('@/lib/appointments/job-handlers')).handleAppointmentJob(accountId, job.type, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'ai.crm_proposals')
      // v3.4-e: stores values for CRM fields as proposals; the write is a crm.sync job of its own.
      await (await import('@/lib/ai/crm-proposals')).handleCrmProposalsJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts, jobId: job.id });
    else if (job.type === 'ai.assess_conversation')
      // Advisory intent and lead assessment; writes only ai_assessments, never sends.
      await (await import('@/lib/ai/assess/job')).handleAssessConversationJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts, jobId: job.id });
    else if (job.type === 'inbox.resolve_summary')
      // v3.0-a: the AI summary of a resolved chat, stored as a private note; never sends.
      await (await import('@/lib/inbox/resolve-summary')).handleResolveSummaryJob(accountId, { conversationId: uuid(job.payload.conversationId), cycle: counter(job.payload.cycle) });
    else if (job.type === 'ai.auto_reply_burst')
      // The AI reply to an inbound text, a few seconds after it arrived; a newer message
      // supersedes it, so a burst of short messages gets one answer. Runs under the
      // inbound's stage checkpoint, so a re-leased job never sends twice.
      await (await import('@/lib/ai/auto-reply')).handleAutoReplyBurstJob(accountId, job.payload, assertLease, job.attempts >= job.max_attempts);
    else if (job.type === 'ai.auto_reply_retry')
      // An inbound text the account-wide AI rate limit deferred; the dispatch re-checks
      // that it is still the newest readable message and that no person took over,
      // under the inbound's stage checkpoint so a re-leased job never sends twice.
      await (await import('@/lib/ai/auto-reply')).handleAutoReplyRetryJob(accountId, job.payload, assertLease, job.attempts >= job.max_attempts);
    else if (job.type === 'ai.cart_activate')
      // v1.5-f: the AI's cart link becomes the contact's one live shop link once Meta accepted it, when the reply's own
      // activation did not happen (the worker died) or failed. Idempotent; waits while the reply's outcome is unsettled.
      await (await import('@/lib/ai/reply-commerce')).handleAiCartActivateJob(accountId, job.payload);
    else if (job.type === 'ai.sales_followup')
      // v1.5-g: the one follow-up of an order the AI took, if still unpaid and the chat still the AI's; sent once, never repeated.
      await (await import('@/lib/ai/sales-followup')).handleSalesFollowupJob(accountId, job.payload);
    else if (job.type === 'ai.auto_label')
      // Adds up to two of the workspace's labels to a new conversation; never sends.
      await (await import('@/lib/ai/auto-label')).handleAutoLabelJob(accountId, job.payload);
    else if (job.type === 'ai.transcribe_audio')
      // Writes out one customer voice note; stores only message_transcripts, never sends.
      await (await import('@/lib/ai/transcribe/job')).handleTranscribeAudioJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts, jobId: job.id });
    else if (job.type === 'ai.translate_message')
      // Translates one incoming message for staff; stores only message_translations, never sends.
      await (await import('@/lib/ai/auto-translate')).handleTranslateMessageJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'ai.voice_followup')
      // A written-out voice note: keyword flows, keyword automations, then the AI, each under the
      // inbound's stage checkpoints, so a re-leased job never sends twice.
      await (await import('@/lib/ai/voice-follow-up')).handleVoiceFollowUpJob(accountId, job.payload, assertLease, job.attempts >= job.max_attempts);
    else if (job.type === 'ai.insight_run')
      // One insight run from a fixed reporting query; skipped (not failed) when AI is unavailable.
      await (await import('@/lib/ai/insights/job')).handleInsightRunJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'ai.retention_sweep')
      await (await import('@/lib/ai/retention')).runAiRetentionSweep(accountId);
    else if (job.type === 'billing.reconcile')
      // Compares the provider's subscription state with the stored row; a difference opens a
      // state_mismatch reconciliation item. Never writes the subscription, never closes an intent.
      await (await import('@/lib/billing/reconciliation')).runBillingReconcile(accountId);
    else if (job.type === 'usage.housekeeping')
      await (await import('@/lib/jobs/usage-housekeeping')).runUsageHousekeeping(accountId);
    else if (job.type === 'billing.usage_alerts')
      // 80% / 100% of a finite limit: one alert per limit, threshold and period (usage_alerts dedupes).
      await (await import('@/lib/billing/usage-alerts')).runUsageAlerts(accountId);
    else if (job.type === 'analytics.rollup')
      // Idempotent upsert of the workspace's last three days into analytics_daily.
      await (await import('@/lib/analytics/rollup-job')).runAnalyticsRollup(accountId);
    else if (job.type === 'analytics.reply_open_times')
      // Open seconds of newly answered waits; each is stored once and never recomputed.
      await (await import('@/lib/analytics/reply-open-times')).runReplyOpenTimes(accountId);
    else if (job.type === 'workspace.export' || job.type === 'workspace.export_sweep')
      // One streamed workspace export into private storage, or the 7-day expiry sweep.
      await (await import('@/lib/jobs/workspace-export')).handleWorkspaceExportJob(accountId, job.type, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'workspace.purge')
      // Re-checked under row locks; deletes nothing unless WORKSPACE_PURGE_ENABLED=true or a platform admin ordered it.
      await (await import('@/lib/privacy/workspace-purge')).runWorkspacePurge(accountId);
    else if (job.type === 'platform.demo_seed')
      // Sample data for the demo workspace (console → Demo); re-checks is_demo under a row lock, fixed ids only.
      await (await import('@/lib/platform/demo')).runDemoSeed(accountId, job.payload);
    else if (job.type === 'inbox.chat_delete')
      // Messages and files of a cleared or deleted chat, in repeatable steps (A01 225); goes on whatever its switch says.
      await (await import('@/lib/inbox/chat-delete-job')).runChatDelete(accountId, job.payload, job.id, assertLease, { lastAttempt: job.attempts >= job.max_attempts });
    else if (job.type === 'contact.erase')
      // Per-contact erasure requested by an admin; every step is idempotent.
      await (await import('@/lib/privacy/contact-erasure')).runContactErasure(accountId, job.payload, job.id);
    else if (job.type === 'api.start_flow')
      // Public API start-flow request (Stage 5): ids re-checked in the tenant; the request id makes a retry a duplicate, never a second run.
      await (await import('@/lib/api/v1/start-flow')).handleApiStartFlowJob(accountId, job.payload);
    else if (job.type === 'flow.member_start')
      // A05: a member started a flow, rule or sequence from the chat; ids re-checked, the browser's request id makes a retry a no-op.
      await (await import('@/lib/flows/member-start')).handleFlowMemberStart(accountId, job.payload, job.attempts > 1);
    else if (job.type === 'flow.ref_start')
      // A06: somebody who has a chat tapped an Instagram ref link; everything is checked again, one tap starts one flow or none.
      await (await import('@/lib/flows/ref-start')).handleFlowRefStart(accountId, job.payload);
    else if (job.type === 'api.contacts_bulk')
      // One pass of a bulk contact update (v3.2-e, job id only); each row and its progress commit together, so a retry goes on where it stopped.
      await (await import('@/lib/api/v1/bulk-contacts')).handleContactsBulkJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts }, assertLease);
    else if (job.type === 'hooks.incoming')
      // One post to an incoming webhook link (receipt id only); the receipt and its outbound intent make a retry a no-op.
      await (await import('@/lib/integrations/incoming-hooks/job')).handleIncomingHookJob(accountId, job.payload, job.attempts >= job.max_attempts);
    else if (job.type === 'crm.sync')
      // One contact to a connected CRM (v2.1-d, ids only): looked up first, created at most once; an unclear outcome waits for an admin.
      await (await import('@/lib/integrations/crm/sync')).handleCrmSyncJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'email_tools.push')
      // v2.4-g: one lead to Mailchimp (ids only), as a pending member; the push row and Mailchimp's idempotent upsert make a retry harmless.
      await (await import('@/lib/integrations/email-tools/push')).handleEmailToolPush(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'clevertap.push')
      // Backlog 276: a workspace's waiting deletions, contacts and events; rows are claimed before each call and an unclear event is never sent again.
      await (await import('@/lib/integrations/clevertap/push')).handleClevertapPush(accountId);
    else if (job.type === 'clevertap.receive')
      // Backlog 276: one person of a CleverTap webhook call (receipt id only); a settled receipt is a no-op.
      await (await import('@/lib/integrations/clevertap/receive')).handleClevertapReceive(accountId, job.payload, job.attempts >= job.max_attempts);
    else if (job.type === 'sms.send')
      // v2.3-a: one SMS (its row's id); the row and its outbound intent make a retry harmless, an unclear answer waits for an admin.
      await (await import('@/lib/sms/send')).handleSmsSendJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'sms.report')
      // v2.3-a: one signed delivery report, already reduced to ids and codes; a repeated or late one changes nothing.
      await (await import('@/lib/sms/reports')).handleSmsReportJob(accountId, job.payload);
    else if (job.type === 'fallback.run')
      // v2.3-d: one backup SMS for a WhatsApp message that certainly failed (id only); its step and its one intent make a retry harmless.
      await (await import('@/lib/fallback/run')).handleFallbackRunJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'sequences.due')
      // Due sequence messages (Stage 5): claimed per subscription, 24-hour window re-checked before each send.
      await (await import('@/lib/sequences/jobs')).handleSequenceJob(accountId);
    else if (job.type === 'events.dispatch')
      // One domain event fanned out once to rules, flows and webhooks (src/lib/events/dispatch.ts).
      await (await import('@/lib/events/dispatch')).handleEventDispatchJob(accountId, job.payload);
    else if (job.type === 'webhooks.record_event')
      // One contact, tag, chat or deal change sent once to the subscribed webhooks (v1.2-c); returns early while off.
      await (await import('@/lib/webhooks/record-event')).handleWebhookRecordEventJob(accountId, job.payload);
    else if (job.type === 'campaign.failed_tag_sync')
      // Adds or removes the failure tag for outcomes recorded elsewhere, or after a tagging error (v1.3-p).
      await (await import('@/lib/broadcasts/failed-tags')).handleFailedTagSyncJob(accountId, job.payload);
    else if (job.type === 'campaign.failed_tag')
      // Automations, flows and sequence exits for a tag a failed campaign message added (v1.3-p), once.
      await (await import('@/lib/broadcasts/failed-tags')).handleFailedTagJob(accountId, job.payload);
    else if (job.type.startsWith('instagram.'))
      // Token sweep, profile fetch and comment private replies; each returns early while Instagram is off.
      await (await import('@/lib/instagram/jobs')).handleInstagramJob(accountId, job.type, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type.startsWith('messenger.'))
      // The name of a new Messenger contact (v2.3-f), and the check of an echo (v2.3-g); returns early while Messenger is off.
      await (await import('@/lib/messenger/jobs')).handleMessengerJob(accountId, job.type, job.payload);
    else if (job.type.startsWith('meta.'))
      // Click-to-WhatsApp ads: lead fetch/backfill, insights sync and Conversions API sends.
      await (await import('@/lib/meta-ads/jobs')).handleMetaAdsJob(accountId, job.type, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type.startsWith('indiamart.'))
      // IndiaMART (ie-g): one pull of new enquiries, or the one auto-reply to an enquiry.
      await (await import('@/lib/integrations/indiamart/jobs')).handleIndiamartJob(accountId, job.type, job.payload,
        { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'whatsapp.template_delete')
      // v3.1-d: one template marked by a bulk delete (id only); re-checked under a row lock, and deleting twice at Meta is harmless.
      await (await import('@/lib/whatsapp/template-delete-job')).runTemplateDelete(accountId, job.payload, job.attempts >= job.max_attempts);
    else if (job.type === 'audience.freeze_segment')
      // A large segment frozen as a list (v3.1-b): its people are copied in one statement.
      await (await import('@/lib/audience/freeze')).handleFreezeSegmentJob(accountId, job.payload, { attempts: job.attempts, maxAttempts: job.max_attempts });
    else if (job.type === 'api_keys.expiry_reminders')
      // v3.2-c: each key's date is stamped and announced in one transaction.
      await (await import('@/lib/api-keys/expiry-reminders')).runApiKeyExpiryReminders(accountId);
    else throw new Error('Unsupported job type');
  });
}
async function sweepFlows(db: ReturnType<typeof createAdminClient>, accountId: string) {
  const { data: runs, error } = await db
    .from('flow_runs')
    .select('id,last_advanced_at,delay_until,wait_until,flow_version_id,flows(fallback_policy)')
    .eq('status', 'active')
    .limit(500);
  if (error) throw new Error('Flow sweep failed');
  // A run pinned to a published version times out by that version's policy (COALESCE with the live flow's for unpinned runs).
  const versionIds = [...new Set((runs ?? []).map((r) => r.flow_version_id).filter((v): v is string => typeof v === 'string'))];
  const versionPolicy = new Map<string, unknown>();
  if (versionIds.length)
    for (const v of await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string; fallback_policy: unknown }[]>`
      SELECT id::text AS id, fallback_policy FROM flow_versions WHERE account_id=${accountId}::uuid AND id = ANY(${versionIds}::uuid[])`,
    getWorkerPrisma()))
      versionPolicy.set(v.id, v.fallback_policy);
  for (const run of runs ?? []) {
    const flow = Array.isArray(run.flows) ? run.flows[0] : run.flows;
    const policy = (run.flow_version_id && versionPolicy.get(run.flow_version_id)) ?? flow?.fallback_policy;
    if (
      Date.now() - Date.parse(staleSince(run)) <
      resolveFallbackPolicy(policy).on_timeout_hours * 3_600_000
    )
      continue;
    const { data: updated, error: updateError } = await db
      .from('flow_runs')
      .update({
        status: 'timed_out',
        ended_at: new Date().toISOString(),
        end_reason: 'stale_sweep',
      })
      .eq('id', run.id)
      .eq('status', 'active')
      .select('id');
    if (updateError) throw new Error('Flow timeout update failed');
    if (updated?.length)
      await db
        .from('flow_run_events')
        .insert({
          flow_run_id: run.id,
          event_type: 'timeout',
          payload: { reason: 'stale_sweep' },
        });
  }
}
