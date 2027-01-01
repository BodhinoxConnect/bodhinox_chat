// ============================================================
// Pausing a sending campaign (Campaigns redesign).
//
// Pause is one conditional update: only a 'sending' dashboard campaign moves
// to 'paused'. The dispatcher checks the status between recipients
// (deliverBroadcast / deliverInstagramBroadcast `shouldStop`), so a pass in
// flight stops after the recipient it is sending, and every recipient not yet
// sent stays 'pending'. broadcastDispatchable and claimBroadcastStart refuse a
// paused campaign, so a queued follow-up pass sends nothing.
//
// Resume (the resume route) flips 'paused' back to 'sending' and queues the
// next pass for the pending recipients. Nothing already sent is sent again:
// each recipient keeps its outbound intent.
// ============================================================

import { Prisma } from '@prisma/client';
import { AuthError } from '@/lib/auth/errors';
import { repeatOnDeadlock } from '@/lib/db/deadlock';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { likePrefix } from '@/lib/flows/replay';
import { RESUME_MAX_PER_REQUEST } from '@/lib/whatsapp/broadcast-resume';
import { FINAL_RECIPIENT_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { settleInstagramSends } from './instagram-sent';
import { insideWindow, windowFromRow } from './send-window';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function assertInWorkspace(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<void> {
  const found = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  if (!found.length) throw new AuthError('Broadcast unavailable', 404, 'not_found');
}

async function audit(tx: TenantTransaction, scope: TenantContext, action: string, broadcastId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${scope.accountId}::uuid,${scope.userId ?? null}::uuid,${action},${broadcastId},
      ${JSON.stringify({ broadcast_id: broadcastId })}::jsonb)`;
}

/**
 * Pause a sending campaign. False when it is not (or no longer) sending, or is
 * an API campaign (those take recipients per request and have nothing queued
 * to hold back); a 404 AuthError when it is not in this workspace.
 * Anybody with campaign rights may pause, stop and cancel (also a scheduled one: schedule.ts), whatever their channel access: an emergency stop.
 */
export async function pauseBroadcast(scope: TenantContext, broadcastId: string): Promise<boolean> {
  return withTenant(scope, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET status='paused', paused_at=now(), pause_reason=NULL, updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status='sending' AND kind<>'api'
      RETURNING id`;
    if (!rows.length) {
      await assertInWorkspace(tx, scope.accountId, broadcastId);
      return false;
    }
    await audit(tx, scope, 'campaigns.paused', broadcastId);
    return true;
  }, getWorkerPrisma());
}

/**
 * Put a paused campaign back to 'sending' so the next dispatch pass may run.
 * False when it is not paused, or when it was set up on a template in review (v1.3-b): that one starts only
 * through its release (awaiting-template). The caller queues the pass.
 *
 * A "Retry failed" whose job came or stopped while the campaign was paused did not do its work, and the pass the caller queues only
 * sends to pending people: that job runs again. It tries only its own list, and of those only who is still failed, so nobody it sent
 * to before the pause gets a second message. One without a list (its first pass, or one that waited for its send window or Meta's rate
 * limit) gets the people who are failed now, at most a pass of them, so not also those the pending pass fails on. Somebody Meta took
 * the message of is among them only when this request has not prepared a new send for them yet (prepareFailedRetry), or the old
 * answer would count as a new message.
 */
export async function unpauseBroadcast(scope: TenantContext, broadcastId: string): Promise<boolean> {
  return withTenant(scope, async (tx) => {
    const [before] = await tx.$queryRaw<{ paused_at: Date | null; retry_request_id: string | null }[]>`SELECT paused_at, retry_request_id::text FROM broadcasts
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status='paused' FOR UPDATE`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET status='sending', paused_at=NULL, pause_reason=NULL, waiting_until=NULL, waiting_reason=NULL, updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status='paused'
        AND pause_reason IS DISTINCT FROM 'awaiting_template' AND pause_reason IS DISTINCT FROM 'template_changed'
      RETURNING id`;
    if (!rows.length) return false;
    await tx.$executeRaw`UPDATE jobs j SET status='pending', attempts=0, run_at=now(), lease_until=NULL, lease_token=NULL, last_error=NULL, updated_at=now(),
        payload=CASE WHEN payload ? 'recipientIds' THEN payload ELSE payload || jsonb_build_object('recipientIds', (
          SELECT COALESCE(jsonb_agg(f.id), '[]'::jsonb) FROM (SELECT r.id FROM broadcast_recipients r
            WHERE r.account_id=${scope.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='failed' AND r.outcome_uncertain_at IS NULL
              AND (r.error_code IS NULL OR r.error_code NOT IN (${Prisma.join([...FINAL_RECIPIENT_CODES])}))
              AND (r.whatsapp_message_id IS NULL OR j.payload->>'retryId' <> COALESCE(${before?.retry_request_id ?? null}::text, ''))
            ORDER BY r.created_at, r.id LIMIT ${RESUME_MAX_PER_REQUEST}::int) f)) END
      WHERE tenant_id=${scope.accountId}::uuid AND type='broadcast.dispatch' AND status='done' AND updated_at >= ${before?.paused_at ?? null}::timestamptz
        AND payload->>'broadcastId'=${broadcastId} AND payload->>'scope'='failed'`;
    await audit(tx, scope, 'campaigns.resumed', broadcastId);
    return true;
  }, getWorkerPrisma());
}

/** The header file a campaign was made with. One older than broadcasts.header_media_url: only a job it had knows it. Null without one. */
export async function campaignHeaderMedia(scope: TenantContext, broadcastId: string): Promise<string | null> {
  const [row] = await withTenant(scope, (tx) => tx.$queryRaw<{ url: string | null }[]>`
    SELECT COALESCE(b.header_media_url, (SELECT j.payload->>'headerMediaUrl' FROM jobs j
      WHERE j.tenant_id=b.account_id AND j.type='broadcast.dispatch' AND j.payload->>'broadcastId'=${broadcastId} AND j.payload->>'headerMediaUrl' IS NOT NULL
      ORDER BY j.created_at DESC LIMIT 1)) AS url
    FROM broadcasts b WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid`, getWorkerPrisma());
  return row?.url ?? null;
}

/**
 * Read by the dispatcher before each recipient: true once a member paused or
 * cancelled the campaign, or its send window (quiet hours) has closed. The
 * dispatcher then requeues the rest for when the window opens (lib/broadcasts/send-window). `oneNumber`: the pass was planned with one
 * number, so it also ends once people were moved to another (backlog 74), or a pass that lost its lock would go on from the old one.
 */
export async function broadcastHalted(accountId: string, broadcastId: string, now = new Date(), oneNumber = false): Promise<boolean> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{
    status: string; several: boolean; send_window_start: number | null; send_window_end: number | null; send_window_time_zone: string | null;
  }[]>`
    SELECT status, number_mode IS NOT NULL AS several, send_window_start, send_window_end, send_window_time_zone
    FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`, getWorkerPrisma());
  if (!rows[0] || rows[0].status === 'paused' || rows[0].status === 'cancelled' || (oneNumber && rows[0].several)) return true;
  const window = windowFromRow(rows[0]);
  return window !== null && !insideWindow(now, window);
}

/**
 * The people of a campaign with a send that is open, unclear or accepted under any of their keys (one per way of writing the phone
 * number, and per retry): Meta may have the message. A clearly refused one ('failed') is not among them.
 * Intent keys are `${account}:broadcast:${broadcast}:${recipientRow}:${variant}` (broadcastIntentKey);
 * the constant prefix uses outbound_intents_key_prefix_idx. A form-session key is not a send.
 */
export async function openSendIds(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<string[]> {
  const prefix = `${accountId}:broadcast:${broadcastId}:`;
  const open = await tx.$queryRaw<{ recipient_id: string }[]>`
    SELECT DISTINCT split_part(substr(idempotency_key, ${prefix.length + 1}::int), ':', 1) AS recipient_id
    FROM outbound_intents
    WHERE account_id=${accountId}::uuid AND idempotency_key LIKE ${likePrefix(prefix)}
      AND idempotency_key NOT LIKE '%:form-sessions'
      AND status IN ('pending','dispatching','unknown','accepted')`;
  return open.map((row) => row.recipient_id).filter((id) => UUID.test(id));
}

/** Unsent recipients become 'cancelled'; rows whose send intent is open stay for reconciliation. */
export interface CancelRemainingResult {
  cancelled: number;
  /** People whose message may have gone out (outcome unknown): left pending, in an Instagram campaign marked unclear. */
  heldForReview: number;
}

/**
 * "Cancel remaining": stop a sending or paused dashboard campaign for good, or an API campaign that waits for the next day
 * (backlog 79); a batch added to that one afterwards is refused (api-campaign.ts).
 * One transaction: the campaign row is locked and moved to 'cancelled' (the
 * dispatcher reads that before every recipient and broadcastDispatchable
 * refuses it, so no later pass sends), then every pending or held-back recipient without an
 * open outbound intent becomes 'cancelled'. A pending row with an intent
 * (dispatching, unknown or accepted: Meta may have it) is left untouched for
 * reconciliation; nothing clears an intent here. In an Instagram campaign such a person gets
 * their result first (settleInstagramSends), or "did not receive" would take them in. Returns null when the
 * campaign is not sending or paused (or is an API campaign that does not wait); a 404 AuthError
 * when it is not in this workspace.
 *
 * It takes the campaign and then its people; saving a refused send takes the person and then, for the counts, the campaign. When
 * PostgreSQL ends the cancel to resolve that deadlock, nothing of it is stored, so it is simply done again. More sends can be
 * saved meanwhile (several under way, backlog 81), hence more than one more try.
 */
export async function cancelRemainingBroadcast(scope: TenantContext, broadcastId: string): Promise<CancelRemainingResult | null> {
  return repeatOnDeadlock(() => withTenant(scope, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET status='cancelled', paused_at=NULL, pause_reason=NULL, updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status IN ('sending','paused') AND (kind<>'api' OR waiting_until IS NOT NULL)
      RETURNING id`;
    if (!rows.length) {
      await assertInWorkspace(tx, scope.accountId, broadcastId);
      return null;
    }
    const unclear = await settleInstagramSends(tx, scope.accountId, broadcastId);
    const held = JSON.stringify(await openSendIds(tx, scope.accountId, broadcastId));
    const cancelled = await tx.$executeRaw`
      UPDATE broadcast_recipients SET status='cancelled', error_message=NULL
      WHERE account_id=${scope.accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status IN ('pending','held')
        AND id NOT IN (SELECT value::uuid FROM jsonb_array_elements_text(${held}::jsonb))`;
    const [{ n: waiting }] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM broadcast_recipients
      WHERE account_id=${scope.accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending'`;
    const n = waiting + unclear;
    // Tidy queued passes; the dispatcher would also skip a cancelled campaign.
    await tx.$executeRaw`UPDATE jobs SET status='done', updated_at=now()
      WHERE tenant_id=${scope.accountId}::uuid AND type='broadcast.dispatch' AND status='pending'
        AND payload->>'broadcastId'=${broadcastId}`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${scope.accountId}::uuid,${scope.userId ?? null}::uuid,'campaigns.cancelled_remaining',${broadcastId},
        ${JSON.stringify({ broadcast_id: broadcastId, cancelled, held_for_review: n })}::jsonb)`;
    return { cancelled, heldForReview: n };
  }, getWorkerPrisma()));
}
