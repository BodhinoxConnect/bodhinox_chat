/**
 * Worker lanes (batch 5). Every job type belongs to one lane, and each worker slot claims from one
 * lane, so a slow kind of work never holds up another:
 *
 * - 'inbound': work a customer or member is waiting on. Every type not listed below lands here, so a
 *   new job type is never stranded. Today that is, among others: whatsapp.webhook, inbound.actions
 *   (rules, flows, away messages and AI replies started by a message), instagram.webhook,
 *   instagram.private_reply, meta.page_webhook, meta.leadgen_fetch, meta.capi_event, events.dispatch
 *   (rules, flows and webhooks fired by a domain event), webhook.delivery, api.start_flow,
 *   flow.member_start, flow.ref_start, flow.replay, ai.auto_reply_retry, ai.auto_reply_burst, ai.voice_followup, ai.assess_conversation, ai.auto_label, whatsapp.status_retry,
 *   payment, billing and Zoom provider events, order and appointment notices, refunds and shipments.
 * - 'timers': everything periodic or due at a time: TIMER_JOB_TYPES.
 * - 'bulk': long-running passes, Graph API batches and work that may come in bursts nobody waits on: BULK_JOB_TYPES.
 *
 * WORKER_CONCURRENCY=1 keeps the old single 'all' lane taking every type.
 */
import { CALLS_WEBHOOK_FIELD, callingEnabled } from '@/lib/whatsapp/calling/flag';
export const BULK_JOB_TYPES = [
  // A campaign pass (time-boxed to about 30 s, then requeued), a crawl or embedding re-index slice, a report or export build,
  // an insight run, a catalogue sync or import.
  'broadcast.dispatch', 'ai.crawl_source', 'ai.embedding_reindex', 'ai.insight_run', 'analytics.report', 'workspace.export', 'inbox.chat_export',
  'commerce.catalog_sync', 'commerce.product_import', 'commerce.platform_import',
  // Meta Graph batches: catalogue pushes, ads sync, audience sync, Instagram profiles and tokens.
  'commerce.meta_catalogue_sync', 'commerce.catalog_push', 'meta.insights_sync', 'meta.leads_sync',
  'meta.ad_objects_sync', 'meta.audience_sync', 'instagram.profile_fetch', 'instagram.token_sweep', 'instagram.insights_sync',
  'instagram.resubscribe', 'instagram.caption_code_poll', 'instagram.next_post_poll',
  // v3.3-d: one step of one Instagram post (up to 11 calls of up to 30 s each, or one publish call of up to 60 s).
  'instagram.post_step',
  // v3.3-e: the first comment under a published post (one call).
  'instagram.first_comment',
  // v2.3-f: the name of one new Messenger contact.
  'messenger.profile_fetch',
  // v2.4-e2: the link page's Instagram grid (one Graph media page per workspace).
  'commerce.link_page_grid',
  // Fan-outs to many buyers: back-in-stock and price-drop runs (200 per run), one email-campaign recipient each.
  'commerce.back_in_stock', 'commerce.price_drop', 'shop.email_send',
  // The nightly per-workspace analytics_daily rollup.
  'analytics.rollup',
  // The downgrade archive for one workspace whose plan terms changed (queued by 20261229000000_plan_feature_locks).
  'billing.enforce_plan_limits',
  // Batch 5: the daily template sync per workspace (Meta Graph pages for each WABA).
  'whatsapp.template_sync',
  // Batch 8: the daily message cost sync per workspace (Meta pricing_analytics for each WABA).
  'whatsapp.message_cost_sync',
  // v2.0-e: joins one call recording's chunks (up to 32 MiB read and written).
  'whatsapp.call_recording_finalize',
  // v2.0-e2: one call recording written out: up to 16 MiB read and a provider call of up to 3 minutes.
  'whatsapp.call_transcribe',
  // v3.4-b: contact details read from that text: one model call nobody waits for.
  'ai.call_details',
  // v3.4-e: values for CRM fields read from a chat: one model call and two CRM reads nobody waits for.
  'ai.crm_proposals',
  // v1.2-d: one post to an incoming webhook link. One link accepts hundreds of posts a minute, so a burst must not hold
  // the inbound slots every workspace's customer messages wait for; this lane prefers workspaces with nothing running.
  'hooks.incoming',
  // v1.4-d: a buyer's cash on delivery answer written to WooCommerce; it waits up to 10 s on a merchant's own server.
  'commerce.store_cod_answer',
  // v1.3-q: blue ticks for one chat. A bulk mark-as-read queues up to 5,000, due one a second so the workspace's campaign keeps its turns.
  'whatsapp.mark_read',
  // v1.4-i: best-customer groups, nightly and after each change to a paid order (a trigger inserts the second); bursts nobody waits on.
  'commerce.rfm_refresh', 'commerce.rfm_refresh_contact',
  // v1.4-j: the daily win-back scan and its messages, up to 500 per workspace and day.
  'commerce.winback_scan', 'commerce.winback',
  // Backlog 357: the nightly count of products bought together, the daily scan and its messages, up to 500 per workspace and day.
  'commerce.product_pairs', 'commerce.product_pick_scan', 'commerce.product_pick',
  // v1.4-f: one DNS question about a shop's own address; a slow DNS server can take seconds to answer.
  'shop.domain_verify',
  // v1.5-a: one voice note written out: a download (up to 30 s) and a provider call (up to 60 s).
  'ai.transcribe_audio',
  // v3.4-c: one incoming message translated for staff: one provider call, one at a time per workspace.
  'ai.translate_message',
  // v1.5-k: the daily automation health check per workspace (read-only, up to 5 s a check).
  'automations.health_scan',
  // The demo workspace's sample data (seed or reset).
  'platform.demo_seed',
  // v1.4-n: one incident email per status page subscriber, about 30 s per pass.
  'status.notify',
  // fix-g: a refunded store order fetched from Shopify, and one store's webhook topics: calls of up to 15 s each to Shopify.
  // B02: one store's access renewed or exchanged.
  'shopify.refund_sync', 'shopify.resubscribe', 'shopify.token_upkeep', 'shopify.cancel_check',
  // v2.1-d: one contact to a CRM: a few calls of up to 10 s each to someone else's server, after every new contact.
  'crm.sync',
  // v2.4-g: one lead to Mailchimp: one call of up to 10 s to someone else's server, after a form or a flow step.
  'email_tools.push',
  // Backlog 276: what waits for a workspace's CleverTap project (calls of up to 10 s each), and one person of a CleverTap webhook call.
  'clevertap.push', 'clevertap.receive',
  // v2.3-a: one SMS (a call of up to 15 s to the provider), and one delivery report (a campaign brings thousands).
  'sms.send', 'sms.report',
  // v2.3-d: one backup SMS (a wait for the provider's pace, then a call of up to 15 s); a campaign can bring a thousand.
  'fallback.run',
  // Backlog 55: one Facebook lead to a Google Sheet: three calls of up to 10 s each to Google.
  'meta.lead_sheet',
  // ie-g: new IndiaMART enquiries of one workspace: one call of up to 10 s to someone else's server, then up to thousands of rows.
  'indiamart.pull',
  // v2.2-g: one appointment to Google Calendar: a few calls of up to 10 s each to someone else's server.
  'appointments.calendar_sync',
  // Backlog 330 c: the coming bookings of one service, 50 at a time, after its kind of meeting link changed.
  'appointments.service_links',
  // v3.0-a: the AI summary note after a resolve: one provider call nobody waits on.
  'inbox.resolve_summary',
  // A01 225: the messages and files of a cleared or deleted chat, passes of about 20 s.
  'inbox.chat_delete',
  // v3.0-e: open seconds of newly answered chats per workspace, every 15 minutes (nothing while the switch is off).
  'analytics.reply_open_times',
  // v3.1-d: one template deleted at Meta (a call of up to 15 s); a bulk delete queues up to 100.
  'whatsapp.template_delete',
  // v3.1-b: one frozen segment copied into a list in a single statement (up to hundreds of thousands of rows).
  'audience.freeze_segment',
  // v3.2-e: a bulk contact update from the public API: up to 500 contacts, 50 per pass, one transaction each.
  'api.contacts_bulk',
  // v3.1-f: an unconfirmed cash on delivery order cancelled in WooCommerce; it waits up to 10 s on a merchant's own server.
  'commerce.store_cod_cancel',
] as const;

export const TIMER_JOB_TYPES = [
  // Automations and flows on a clock.
  'automation.schedule', 'automation.resume', 'automation.trigger', 'flow.timer', 'flow.sweep', 'sequences.due',
  // P3 row 10a: contact_date flow sweeps and their starts.
  'flow.date_sweep', 'flow.date_start',
  // P3 row 10: scheduled flow starts (queued by automation.schedule).
  'flow.schedule_start',
  // Inbox and notification sweeps.
  'inbox.sla_check', 'inbox.auto_resolve', 'inbox.reassign', 'inbox.handoff_reminder', 'inbox.reminders_due', 'inbox.scheduled_replies_due',
  // A04 237: the holding reply to a customer who waits, due after the workspace's minutes.
  'inbox.wait_reply',
  'inbox.notification_digest', 'inbox.notification_push', 'inbox.assignment_alert', 'instagram.ai_comments',
  // v3.3-d: Instagram posts due soon, to publish or to settle.
  'instagram.posts_due',
  // Reminders, holds and follow-ups due at a time.
  'appointments.reminder', 'appointments.hold_expire', 'appointments.followup', 'commerce.reservation_expiry',
  'commerce.abandoned_cart', 'commerce.browse_reminder', 'web_forms.reminder', 'commerce.order_followup', 'commerce.review_request', 'commerce.shipment_track',
  'shop.referral_reward', 'shop.theme_plan', 'commerce.cod_prepaid_offer', 'payments.link_reminder', 'payments.failed_check', 'commerce.cod_followup',
  // Periodic sweeps, reconciliation, schedules, health and retention.
  'whatsapp.health_sync', 'analytics.report_schedules', 'analytics.report_sweep', 'payments.reconcile_sweep',
  'fulfilment.sweep', 'billing.lifecycle_sweep', 'billing.reconcile', 'usage.housekeeping', 'billing.usage_alerts', 'meta.ad_rules',
  'meta.deal_events', 'workspace.export_sweep', 'inbox.chat_export_sweep', 'workspace.purge', 'workspace.purge_storage',
  'ai.retention_sweep', 'data.retention_sweep',
  // fix-l: the daily OpenRouter price refresh (nothing is queued while AI_ENABLED is off).
  'ai.price_refresh',
  // v2.0-a: closes WhatsApp calls left ringing (only queued while WHATSAPP_CALLING_ENABLED is on).
  'whatsapp.calls_sweep',
  // v1.1-e: the hourly phone-app inactivity check (only queued while PHONE_APP_INACTIVITY_ALERTS_ENABLED is on).
  'whatsapp.phone_app_inactivity',
  // v1.3-d: the summary of failed automations (only queued while AUTOMATION_FAILURE_SUMMARY_ENABLED is on).
  'automations.failure_summary',
  // v1.3-h: due task reminders (only queued while TASKS_ON_LEADS_ENABLED is on).
  'tasks.reminders_due',
  // v1.3-i: tasks for deals closing soon (only queued while TASKS_ON_LEADS_ENABLED is on).
  'deals.closing_reminders',
  // v1.4-m: picks the better version of an A/B campaign once its wait is over.
  'broadcast.ab_decide',
  // v2.2-e: customer tickets due soon or overdue (only queued while CUSTOMER_TICKETS_ENABLED is on).
  'tickets.due_sweep',
  // v3.2-c: API keys that expire soon (only queued while API_KEY_EXPIRY_ENABLED is on).
  'api_keys.expiry_reminders',
] as const;

/**
 * The key whose advisory lock a run holds, null for none. The lock pins a second connection for the whole run, which workerConnections counts for
 * the inbound slots only. A crm.sync job (and v2.4-g's email_tools.push, v2.3-a's sms.send, v2.3-d's fallback.run) waits on someone else's server and an inbox.chat_delete
 * pass (A01 225) takes about 20 s in the bulk lane, and v3.4-c's ai.translate_message waits on the AI provider, so they run without one: the claim still takes one job per connection at a
 * time, and should a run outlive its lease, its create goes through dispatchOnce and its token renewal holds its own lock.
 */
const NO_RUN_LOCK = new Set(['crm.sync', 'email_tools.push', 'clevertap.push', 'inbox.chat_delete', 'sms.send', 'fallback.run', 'ai.translate_message']);
export const runLockKey = (job: { type: string; lane_key?: string | null }): string | null =>
  (NO_RUN_LOCK.has(job.type) ? null : job.lane_key ?? null);

/** 'all': any due job (one-lane worker and tests); otherwise the lane's own types. */
export type JobLane = 'all' | 'inbound' | 'timers' | 'bulk';

const bulk = new Set<string>(BULK_JOB_TYPES);
const timers = new Set<string>(TIMER_JOB_TYPES);

export function jobLane(type: string): Exclude<JobLane, 'all'> {
  return bulk.has(type) ? 'bulk' : timers.has(type) ? 'timers' : 'inbound';
}

export interface LaneSlots { inbound: number; timers: number; bulk: number }
export const DEFAULT_LANE_SLOTS: LaneSlots = { inbound: 2, timers: 1, bulk: 2 };
const MAX_LANE_SLOTS = 8;

function slotCount(raw: string | undefined, fallback: number): number {
  const value = raw?.trim() && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return value >= 1 && value <= MAX_LANE_SLOTS ? value : fallback;
}

/** One slot per lane: what a worker with a small DB_POOL_SIZE runs when no slot count is set. */
export const SMALL_POOL_LANE_SLOTS: LaneSlots = { inbound: 1, timers: 1, bulk: 1 };

/**
 * WORKER_INBOUND_SLOTS, WORKER_TIMER_SLOTS and WORKER_BULK_SLOTS: integers 1 to 8, defaults 2, 1 and 2.
 * When none is set and DB_POOL_SIZE (default 10) is smaller than the defaults need, one slot per lane,
 * so the slots never wait on the pool for connections they cannot get.
 */
export function laneSlots(env: Record<string, string | undefined> = process.env): LaneSlots {
  const explicit = [env.WORKER_INBOUND_SLOTS, env.WORKER_TIMER_SLOTS, env.WORKER_BULK_SLOTS].some((v) => v?.trim());
  const pool = Number(env.DB_POOL_SIZE || '10');
  const defaults = !explicit && Number.isFinite(pool) && pool < workerConnections(DEFAULT_LANE_SLOTS)
    ? SMALL_POOL_LANE_SLOTS : DEFAULT_LANE_SLOTS;
  return {
    inbound: slotCount(env.WORKER_INBOUND_SLOTS, defaults.inbound),
    timers: slotCount(env.WORKER_TIMER_SLOTS, defaults.timers),
    bulk: slotCount(env.WORKER_BULK_SLOTS, defaults.bulk),
  };
}

/**
 * Database connections the worker can hold at once: one per slot, one more per inbound slot (the
 * transaction holding a conversation's advisory lock while its job runs), the scheduler and the
 * heartbeat. Keep it at or below DB_POOL_SIZE (default 10; the defaults need 9).
 */
export function workerConnections(slots: LaneSlots): number {
  return slots.inbound * 2 + slots.timers + slots.bulk + 2;
}

/** One 'all' lane when WORKER_CONCURRENCY=1; otherwise the per-lane slot counts. */
export function workerLanes(env: Record<string, string | undefined> = process.env): JobLane[] {
  if (env.WORKER_CONCURRENCY?.trim() === '1') return ['all'];
  const slots = laneSlots(env);
  return [
    ...Array.from({ length: slots.inbound }, () => 'inbound' as const),
    ...Array.from({ length: slots.timers }, () => 'timers' as const),
    ...Array.from({ length: slots.bulk }, () => 'bulk' as const),
  ];
}

/** Idle wait after `misses` empty claims in a row: 250 ms doubling to `maxMs`; 0 misses means work was found. */
export function idleDelayMs(misses: number, baseMs = 250, maxMs = 5_000): number {
  if (misses <= 0) return 0;
  return Math.min(maxMs, baseMs * 2 ** Math.min(misses - 1, 20));
}

/** Inbound waits at most 2 s between polls when idle (a customer may be waiting); other lanes 5 s. */
export function laneIdleMaxMs(lane: JobLane): number {
  return lane === 'inbound' || lane === 'all' ? 2_000 : 5_000;
}

const MAX_KEY = 200;

/** The lane key of a conversation's inbound.actions jobs: they run one at a time, oldest first. */
export function conversationLaneKey(conversationId: string): string {
  return `conversation:${conversationId}`;
}

/**
 * The lane key of a WhatsApp webhook delivery: `wa:<phone number id>:<customer wa id>` when every
 * message and status in it belongs to one chat, else null (template and account updates, or a
 * batch spanning chats, run unkeyed). Deliveries for one chat are then ingested in arrival order.
 */
export function webhookLaneKey(payload: Record<string, unknown>): string | null {
  const keys = new Set<string>();
  const calls = callingEnabled();
  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray((entry as { changes?: unknown })?.changes) ? (entry as { changes: unknown[] }).changes : [];
    for (const change of changes) {
      const value = (change as { value?: Record<string, unknown> })?.value;
      if (!value || typeof value !== 'object') continue;
      const phoneNumberId = (value.metadata as { phone_number_id?: unknown } | undefined)?.phone_number_id;
      if (calls && (change as { field?: unknown }).field === CALLS_WEBHOOK_FIELD) {
        // v2.0-a: one call's events (calls[] and statuses[] carry the call id) are ingested in arrival order.
        const ids = [
          ...(Array.isArray(value.calls) ? value.calls.map((c: { id?: unknown }) => c?.id) : []),
          ...(Array.isArray(value.statuses) ? value.statuses.map((s: { id?: unknown }) => s?.id) : []),
        ];
        for (const id of ids) {
          if (typeof phoneNumberId !== 'string' || typeof id !== 'string') return null;
          keys.add(`wacall:${phoneNumberId}:${id}`);
        }
        continue;
      }
      const parties = [
        ...(Array.isArray(value.messages) ? value.messages.map((m: { from?: unknown }) => m?.from) : []),
        ...(Array.isArray(value.statuses) ? value.statuses.map((s: { recipient_id?: unknown }) => s?.recipient_id) : []),
      ];
      for (const party of parties) {
        if (typeof phoneNumberId !== 'string' || typeof party !== 'string') return null;
        keys.add(`wa:${phoneNumberId}:${party}`);
      }
    }
  }
  if (keys.size !== 1) return null;
  const [key] = keys;
  return key.length <= MAX_KEY ? key : null;
}
