import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { defaultMaxAttempts, LONG_RETRY_ATTEMPTS, retryDecision } from './retry';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { BULK_JOB_TYPES, TIMER_JOB_TYPES, webhookLaneKey, type JobLane } from './lanes';

export { BULK_JOB_TYPES, TIMER_JOB_TYPES, type JobLane };
/** lane_key: jobs sharing one (one conversation or chat) run one at a time, oldest first. Null for most jobs. */
export interface Job { id: string; type: string; tenant_id: string | null; payload: Record<string, unknown>; attempts: number; max_attempts: number; lease_token: string; lane_key?: string | null }
export interface JobOptions { tenantId?: string; runAt?: Date; dedupeKey?: string; maxAttempts?: number; requeueCompleted?: boolean }
const types = new Set(['whatsapp.webhook', 'inbound.actions', 'automation.trigger', 'broadcast.dispatch', 'webhook.delivery', 'automation.resume', 'automation.schedule', 'flow.sweep', 'flow.timer', 'whatsapp.health_sync', 'inbox.notification_digest', 'inbox.notification_push', 'whatsapp.status_retry',
  'instagram.token_sweep', 'instagram.insights_sync', 'instagram.caption_code_poll', 'instagram.next_post_poll', 'instagram.profile_fetch', 'instagram.private_reply', 'instagram.resubscribe',
  // v3.3-d: one step of one Instagram post (instagram.posts_due is queued per workspace by scheduleInstagramPosts).
  'instagram.post_step',
  // Phase 12: replay of a failed flow run, and due scheduled reports per workspace.
  'flow.replay', 'analytics.report_schedules',
  // Phase 13: AI assessment (debounced per conversation), insight runs and daily AI data retention.
  'ai.assess_conversation', 'ai.insight_run', 'ai.retention_sweep',
  // An inbound AI auto-reply deferred by the account-wide rate limit.
  'ai.auto_reply_retry',
  // An inbound AI auto-reply waiting a few seconds for the rest of a burst of messages.
  'ai.auto_reply_burst',
  // v1.5-f: activates an AI cart link once Meta accepted it (inserted directly by lib/ai/reply-commerce openAiCart).
  'ai.cart_activate',
  // v1.5-g: the one follow-up of an order the AI took (inserted directly by lib/ai/sales-followup queueSalesFollowupTx).
  'ai.sales_followup',
  // Auto-labelling of a new conversation (one job per conversation).
  'ai.auto_label',
  // v1.5-k: "Check again" on the automation health page (lib/automations/doctor/scan).
  'automations.health_scan',
  // v1.5-a: writes out one voice note (inserted directly with its message_transcripts row by lib/ai/transcribe/enqueue.ts).
  'ai.transcribe_audio',
  // v3.4-c: one incoming message in the team language (inserted directly with its message_translations row by lib/ai/auto-translate.ts).
  'ai.translate_message',
  // v1.5-b: the bots' turn for a written-out voice note (inserted directly with its transcript by lib/ai/transcribe/enqueue.ts).
  'ai.voice_followup',
  // Stage 5: public API flow starts and due sequence messages (both also inserted directly with their own dedupe keys).
  'api.start_flow', 'api.contacts_bulk', 'sequences.due',
  // Store plan Phase 4: a queued product CSV import.
  'commerce.product_import', 'commerce.platform_import',
  // Store plan Phase 4: an admin's "Sync now" of the full Meta catalogue sync (changes queue it from database triggers).
  'commerce.meta_catalogue_sync',
  // fix-g: a store order's refunded total from Shopify, and the one-time webhook re-subscribe (both inserted directly).
  // B02: one store's access renewed or exchanged (inserted directly by its hourly scheduler).
  // B02 329 c: reads whether Shopify did what an admin asked for (inserted directly, with the request).
  'shopify.refund_sync', 'shopify.resubscribe', 'shopify.token_upkeep', 'shopify.cancel_check',
  // v2.4-e2: the link page's Instagram grid refresh (also inserted directly by the sweep and the settings save).
  'commerce.link_page_grid',
  // Khaga Support: one support-link event to the SOP app (queued by the outbox trigger; requeued after the event before it).
  'support.link_deliver',
  // Batch 5: the daily per-workspace template sync from Meta (lib/whatsapp/template-sync-job).
  'whatsapp.template_sync',
  // Batch 7: a WhatsApp Business app number's one-time contacts and history requests (queued by the coexistence connect).
  'whatsapp.coexistence_sync',
  // Batch 8: the daily per-workspace message cost sync from Meta (lib/whatsapp/message-cost-sync).
  'whatsapp.message_cost_sync',
  // v2.0-a: the one-minute sweep that closes WhatsApp calls left ringing (lib/whatsapp/calling/sweep).
  'whatsapp.calls_sweep',
  // v2.0-c: the automatic request for permission to call after a missed call (lib/whatsapp/calling/permission-job).
  'whatsapp.call_permission_request',
  // v2.0-c: ends a call we placed that nobody is on (lib/whatsapp/calling/orphan-call).
  'whatsapp.call_orphan_terminate',
  // left-a: declines a call that came in outside the number's hours, and the one message after a missed call
  // (lib/whatsapp/calling/hours-reject, missed-call-message; payloads hold the call id only).
  'whatsapp.call_hours_reject', 'whatsapp.missed_call_message',
  // v2.0-e: joins a call recording's chunks, and the optional "this call is recorded" text (payloads hold ids only).
  'whatsapp.call_recording_finalize', 'whatsapp.call_recording_notice',
  // v2.0-e2: writes out one call recording (inserted directly with its row by lib/calls/transcripts.ts).
  'whatsapp.call_transcribe',
  // v3.4-b: reads contact details from that text (inserted directly with it by lib/calls/transcripts.ts).
  'ai.call_details',
  // v3.4-e: reads a customer's newest messages for values of chosen CRM fields.
  'ai.crm_proposals',
  // v1.1-r: deletes the stored file of a message the customer deleted (queued in SQL by message-revoke.ts).
  'whatsapp.revoked_media_delete',
  // v1.1-r: a delete notice handled before its message was stored, tried again.
  'whatsapp.message_revoke_retry',
  // An Instagram unsend notice handled before its message was stored, tried again.
  'instagram.message_unsend_retry',
  // A04: a message edit handled before its message was stored, tried again (both channels).
  'inbox.message_edit_retry',
  // v1.3-p: starts what listens to a tag a failed campaign message added (inserted directly by failed-tags.ts).
  'campaign.failed_tag',
  // v1.3-p: the tag change itself, for a reconciled recipient or after a tagging error (same file).
  'campaign.failed_tag_sync',
  // v1.3-q: blue ticks for one chat (inserted directly by lib/whatsapp/read-receipts.ts).
  'whatsapp.mark_read',
  // spam-a: blocks or unblocks one customer on WhatsApp, once (inserted directly by lib/whatsapp/user-block.ts).
  'whatsapp.block_user',
  // v1.4-p: the "new device signed in" email, claimed on the device before it is sent.
  'auth.device_alert_email',
  // v1.4-i: best-customer groups, nightly per workspace and one buyer after a paid order changed (the second is queued by a trigger on orders).
  'commerce.rfm_refresh', 'commerce.rfm_refresh_contact',
  // v1.4-m: picks the better version of an A/B campaign (also inserted directly by lib/broadcasts/ab-winner).
  'broadcast.ab_decide',
  // v1.4-f: looks for a shop address's TXT record (queued by the claim, "Check now", itself until it is found, and daily once it is proven).
  'shop.domain_verify',
  // v1.4-n: status page emails (both first inserted by the database functions that cause them).
  'status.confirm_email', 'status.notify',
  // A planned design going live, or the one before it coming back (inserted directly by lib/commerce/shop-publish-plans).
  'shop.theme_plan',
  // v2.1-d: one contact sent to a connected CRM (queued by a trigger on contacts and by lib/integrations/crm/sync-queue).
  'crm.sync',
  // v2.4-g: one lead to Mailchimp (inserted directly by lib/integrations/email-tools/queue).
  'email_tools.push',
  // Backlog 276: to and from CleverTap (inserted directly by lib/integrations/clevertap).
  'clevertap.push', 'clevertap.receive',
  // v2.3-a: one SMS, and one delivery report about one (both inserted directly by lib/sms).
  'sms.send', 'sms.report',
  // v2.3-d: one backup SMS (inserted directly by lib/fallback/trigger).
  'fallback.run',
  // v2.2-e: webhooks of a customer ticket change and the "ticket solved" message (inserted directly by lib/customer-tickets/outbox).
  'tickets.event', 'tickets.solved_message',
  // v3.0-a: the AI summary note after a member resolves a chat (inserted directly by lib/inbox/resolve-summary-queue.ts).
  'inbox.resolve_summary',
  // v3.1-d: deletes one template at Meta and here (inserted directly by lib/whatsapp/template-organise).
  'whatsapp.template_delete']);
export async function enqueueJob(type: string, payload: Record<string, unknown>, options: JobOptions = {}): Promise<string> {
  assertLiveEffects('job');
  if (!types.has(type) || JSON.stringify(payload).length > 2 * 1024 * 1024) throw new Error('Invalid job contract');
  const rows = await getWorkerPrisma().$queryRaw<{ id: string }[]>`
    INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
    VALUES(${type},${options.tenantId ?? null}::uuid,${JSON.stringify(payload)}::jsonb,${options.dedupeKey ?? null},${options.runAt ?? new Date()},${options.maxAttempts ?? defaultMaxAttempts(type)})
    ON CONFLICT(dedupe_key) DO UPDATE SET
      status=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN 'pending' ELSE jobs.status END,
      attempts=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN 0 ELSE jobs.attempts END,
      run_at=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN EXCLUDED.run_at ELSE jobs.run_at END,
      payload=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN EXCLUDED.payload ELSE jobs.payload END,
      max_attempts=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN EXCLUDED.max_attempts ELSE jobs.max_attempts END,
      lease_until=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN NULL ELSE jobs.lease_until END,
      lease_token=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN NULL ELSE jobs.lease_token END,
      last_error=CASE WHEN ${options.requeueCompleted===true} AND jobs.status IN ('done','failed') THEN NULL ELSE jobs.last_error END
    WHERE jobs.type=EXCLUDED.type AND jobs.tenant_id IS NOT DISTINCT FROM EXCLUDED.tenant_id RETURNING id`;
  if(!rows.length) throw new Error('Job dedupe identity mismatch');
  return rows[0].id;
}
/**
 * One job per workspace in a single statement (the scheduler's per-workspace sweeps). Each entry
 * keeps the dedupe key a one-by-one insert would use; an existing key is left as it is. Returns how
 * many jobs were inserted.
 */
export async function enqueueTenantJobs(type: string, payload: Record<string, unknown>,
  entries: { tenantId: string; dedupeKey: string }[], maxAttempts = defaultMaxAttempts(type)): Promise<number> {
  assertLiveEffects('job');
  if (!/^[a-z_]+\.[a-z_]+$/.test(type)) throw new Error('Invalid job contract');
  if (!entries.length) return 0;
  return getWorkerPrisma().$executeRaw`
    INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    SELECT ${type},t.tenant_id,${JSON.stringify(payload)}::jsonb,t.dedupe_key,${maxAttempts}
    FROM unnest(${entries.map((e) => e.tenantId)}::uuid[],${entries.map((e) => e.dedupeKey)}::text[]) AS t(tenant_id,dedupe_key)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}
/**
 * Receipt and its processing job commit atomically before the HTTP acknowledgment. A delivery for
 * one chat carries that chat's lane key, so one chat's deliveries are ingested in arrival order.
 */
export async function persistWebhook(rawBody: string, payload: Record<string, unknown>): Promise<string> {
  if (Buffer.byteLength(rawBody) > 2 * 1024 * 1024) throw new Error('Webhook exceeds size limit');
  const dedupeKey = createHash('sha256').update(rawBody).digest('hex');
  const laneKey = webhookLaneKey(payload);
  return getWorkerPrisma().$transaction(async tx => {
    const receipt = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO webhook_receipts(provider,dedupe_key,payload) VALUES('meta',${dedupeKey},${JSON.stringify(payload)}::jsonb)
      ON CONFLICT(dedupe_key) DO UPDATE SET dedupe_key=EXCLUDED.dedupe_key RETURNING id`;
    await tx.$executeRaw`INSERT INTO jobs(type,payload,dedupe_key,max_attempts,lane_key) VALUES('whatsapp.webhook',${JSON.stringify({ receiptId: receipt[0].id })}::jsonb,${'webhook:' + receipt[0].id},${LONG_RETRY_ATTEMPTS},${laneKey}) ON CONFLICT(dedupe_key) DO NOTHING`;
    return receipt[0].id;
  });
}

const bulkTypes: string[] = [...BULK_JOB_TYPES];
const timerTypes: string[] = [...TIMER_JOB_TYPES];
function laneFilter(lane: JobLane): Prisma.Sql {
  if (lane === 'bulk') return Prisma.sql`AND j.type = ANY(${bulkTypes}::text[])`;
  if (lane === 'timers') return Prisma.sql`AND j.type = ANY(${timerTypes}::text[])`;
  if (lane === 'inbound') return Prisma.sql`AND NOT (j.type = ANY(${bulkTypes}::text[]) OR j.type = ANY(${timerTypes}::text[]))`;
  return Prisma.empty;
}

/** A04: a customer's edited text waits in this job (inbox/message-edit.ts); it goes when the last attempt failed. */
const withoutEditText = Prisma.sql`payload=CASE WHEN type='inbox.message_edit_retry' THEN payload - 'text' ELSE payload END`;

/**
 * Claims the oldest due job of `lane` (run_at, id), with two rules on top of that order:
 * - A keyed job (lane_key: one conversation or chat) is taken only when no job of its key runs
 *   under a live lease and none older is still due. Several inbound slots therefore never run one
 *   conversation's jobs at once or out of order: a row another slot is claiming right now is still
 *   'pending' in this snapshot, so the newer job waits behind it.
 * - The bulk lane prefers workspaces with no bulk job running, so one workspace's campaigns or
 *   exports never hold every bulk slot while another workspace has bulk work due.
 */
export async function claimJob(lane: JobLane = 'all'): Promise<Job | null> {
  const lease = randomUUID();
  const fairness = lane === 'bulk'
    ? Prisma.sql`(j.tenant_id IS NOT NULL AND EXISTS(SELECT 1 FROM jobs r WHERE r.tenant_id=j.tenant_id AND r.status='running'
        AND r.lease_until>=NOW() AND r.type = ANY(${bulkTypes}::text[]))),`
    : Prisma.empty;
  const rows = await getWorkerPrisma().$queryRaw<Job[]>`
    WITH exhausted AS (
      UPDATE jobs SET status='failed',lease_until=NULL,lease_token=NULL,
        last_error='Job attempt limit reached after an expired lease',updated_at=NOW(),${withoutEditText}
      WHERE attempts>=max_attempts AND (status='pending' OR (status='running' AND lease_until<NOW()))
      RETURNING id
    ), candidate AS (
      SELECT j.id FROM jobs j WHERE j.attempts<j.max_attempts AND
        ((j.status='pending' AND j.run_at<=NOW()) OR (j.status='running' AND j.lease_until<NOW()))
        ${laneFilter(lane)}
        AND (j.lane_key IS NULL OR NOT EXISTS(
          SELECT 1 FROM jobs o WHERE o.lane_key=j.lane_key AND o.id<>j.id AND o.status IN ('pending','running') AND (
            (o.status='running' AND o.lease_until>=NOW())
            OR (o.attempts<o.max_attempts AND (o.run_at,o.id)<(j.run_at,j.id) AND (o.status='pending' OR o.lease_until<NOW())))))
      ORDER BY ${fairness} j.run_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1
    ) UPDATE jobs j SET status='running',attempts=j.attempts+1,lease_token=${lease}::uuid,lease_until=NOW()+INTERVAL '90 seconds',updated_at=NOW()
      FROM candidate WHERE j.id=candidate.id RETURNING j.*`;
  return rows[0] ?? null;
}
export async function heartbeat(job: Job) {
  return getWorkerPrisma().$executeRaw`UPDATE jobs SET lease_until=NOW()+INTERVAL '90 seconds' WHERE id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND status='running'`;
}

/** Another run of the same lane key still holds its lock (a run that outlived its lease). Nothing ran. */
export class LaneBusyError extends Error {
  constructor() { super('Lane key busy'); this.name = 'LaneBusyError'; }
}
/** The work may not happen before `until` and nothing of it ran (v2.3-b: a promotional SMS outside its hours). */
export class JobHeldError extends Error {
  constructor(readonly until: Date) { super('Held until a later time'); this.name = 'JobHeldError'; }
}
/** Longer than any handler; a run past it loses the lock, never its job (the lease still fences it). */
const LANE_LOCK_TIMEOUT_MS = 15 * 60_000;

/**
 * Runs a keyed job under a transaction-level advisory lock on its lane key. Transaction-level, not
 * session-level: the pool gives each query any free connection, so a session lock could be taken on
 * one connection and released on another (or never). The lock transaction pins one connection for
 * the run and runs nothing else; PostgreSQL drops the lock when it ends or its connection dies, so
 * a crashed worker never leaves a conversation locked. The claim already keeps one running job per
 * key; the lock also covers a run that outlived its lease while the reclaimed job starts.
 */
export async function withLaneLock<T>(laneKey: string | null | undefined, work: () => Promise<T>): Promise<T> {
  if (!laneKey) return work();
  return getWorkerPrisma().$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`job-lane:${laneKey}`}, 0)) AS locked`;
    if (!row?.locked) throw new LaneBusyError();
    return work();
  }, { maxWait: 10_000, timeout: LANE_LOCK_TIMEOUT_MS });
}

export async function finishJob(job: Job, error?: unknown) {
  if (!error) {
    await getWorkerPrisma().$executeRaw`UPDATE jobs SET status='done',lease_until=NULL,updated_at=NOW() WHERE id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND status='running'`;
    return;
  }
  if (error instanceof LaneBusyError) {
    // Nothing ran: back in the queue shortly, without spending an attempt.
    await getWorkerPrisma().$executeRaw`UPDATE jobs SET status='pending',attempts=GREATEST(attempts-1,0),run_at=NOW()+INTERVAL '2 seconds',lease_until=NULL,updated_at=NOW()
      WHERE id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND status='running'`;
    return;
  }
  if (error instanceof JobHeldError) {
    // Back in the queue for that time, without spending an attempt; never in the past, so it cannot spin.
    await getWorkerPrisma().$executeRaw`UPDATE jobs SET status='pending',attempts=GREATEST(attempts-1,0),run_at=GREATEST(${error.until},NOW()+INTERVAL '5 seconds'),lease_until=NULL,updated_at=NOW()
      WHERE id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND status='running'`;
    return;
  }
  const uncertain = error instanceof Error && error.name === 'UncertainDispatchError';
  const decision = retryDecision({ attempts: job.attempts, maxAttempts: job.max_attempts, uncertain });
  // Persist a sanitized category, never provider URLs, tokens or customer content.
  await getWorkerPrisma().$executeRaw`UPDATE jobs SET status=${decision.status},run_at=${new Date(Date.now() + decision.delayMs)},lease_until=NULL,last_error=${uncertain ? 'Provider send outcome requires reconciliation' : 'Job execution failed; inspect correlated server logs'},updated_at=NOW()${decision.status === 'failed' ? Prisma.sql`,${withoutEditText}` : Prisma.empty}
    WHERE id=${job.id}::uuid AND lease_token=${job.lease_token}::uuid AND status='running'`;
}
