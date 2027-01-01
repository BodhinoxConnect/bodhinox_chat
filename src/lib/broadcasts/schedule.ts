// ============================================================
// Scheduled campaigns. A scheduled broadcast's initial dispatch job
// waits in the queue until `scheduled_at` (jobs.run_at). Starting,
// cancelling and rescheduling are single conditional updates, so a
// schedule fires at most once and a cancelled one never sends.
// ============================================================

import { Prisma } from '@prisma/client';
import { AuthError } from '@/lib/auth/errors';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { lostVersionUnavailable, versionTemplateUnavailable } from './ab-variants';
import { parseSchedule } from './create-campaign';
import { FINAL_RECIPIENT_CODES, templateUnavailable, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { likePrefix } from '@/lib/flows/replay';
import { syncFailedTag } from './failed-tags';
import { startOfChosenDay } from './local-time';
import { workspaceTimezone } from '@/lib/analytics/range';
import { campaignFailureTagEnabled } from './failure-tag-flag';
import { assertStoredCampaignNumbers } from './number-access';
import { numbersToRetry } from './several-numbers';
import type { ResumeScope } from '@/lib/whatsapp/broadcast-resume';

const initialJob = (id: string) => `broadcast:${id}:initial`;

/**
 * Read-only gate: false for a cancelled or paused campaign, one scheduled for later, a suspended (billing or admin) or
 * closing workspace, or a plan without campaigns (held, nothing sent; Resume after upgrading).
 */
export async function broadcastDispatchable(accountId: string, broadcastId: string): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT (status NOT IN ('cancelled','paused') AND (status<>'scheduled' OR scheduled_at<=now())
      -- A suspended workspace (unpaid after grace) holds its campaigns; Resume after paying.
      AND NOT EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id=broadcasts.account_id AND s.status='suspended')
      -- So does an admin-suspended or closing workspace (the same rule as suspensionReason); Resume after reactivation.
      AND NOT EXISTS (SELECT 1 FROM account_lifecycle l WHERE l.account_id=broadcasts.account_id AND l.status IN ('admin_suspended','closing'))) AS ok
    FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
    // The plan is read in the same transaction (no second one per dispatch pass).
    return rows[0]?.ok === true && (await getEntitlements(tx, accountId)).features.broadcasts === true;
  }, getWorkerPrisma());
}

/**
 * One dispatch pass per campaign at a time, so a Resume during a throttle
 * backoff cannot run beside the waiting pass. A lock older than 30 minutes
 * is treated as left by a crashed worker. Returns the lock's own time, with which
 * only this pass gives it back; null when another pass has it.
 */
export async function lockBroadcastDelivery(accountId: string, broadcastId: string): Promise<string | null> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ lock: string }[]>`
    UPDATE broadcasts SET delivery_locked_at=now()
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid
      AND (delivery_locked_at IS NULL OR delivery_locked_at < now() - interval '30 minutes')
    RETURNING delivery_locked_at::text AS lock`, getWorkerPrisma());
  return rows[0]?.lock ?? null;
}

/** Gives back this pass's own lock. A pass that ran for so long that another one took over leaves the other's lock alone. */
export async function unlockBroadcastDelivery(accountId: string, broadcastId: string, lock: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    UPDATE broadcasts SET delivery_locked_at=NULL WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid
      AND delivery_locked_at=${lock}::timestamptz`, getWorkerPrisma());
}

/**
 * Start one "Retry failed" request (its retryId), under the delivery lock and
 * before the pass is planned. Rows Meta accepted and a status webhook later
 * failed (status 'failed' with a message id) get the next retry generation and
 * lose the old message id, so the pass sends them again under a new intent key
 * instead of replaying the old accepted one. The retryId is recorded on the
 * campaign in the same transaction, so a requeued or retried pass of the same
 * request never bumps (and so never resends) twice. Uncertain rows are left to
 * staff reconciliation. Returns the number of rows set up for a new send.
 */
export async function prepareFailedRetry(accountId: string, broadcastId: string, retryId: string, scope: ResumeScope = 'failed', allowed?: readonly string[]): Promise<number> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const claimed = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET retry_request_id=${retryId}::uuid
      WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid
        AND retry_request_id IS DISTINCT FROM ${retryId}::uuid
      RETURNING id`;
    if (!claimed.length) return 0;
    // Not sent by this request (planBroadcastResume), so they keep their message id.
    const skipped = await lostVersionUnavailable(tx, accountId, broadcastId);
    // The same for people of a number that cannot send now, or that the member who asked may not use (backlog 74).
    const out = scope === 'failed' ? (await numbersToRetry(tx, accountId, broadcastId, allowed))?.out ?? [] : [];
    return tx.$executeRaw`
      UPDATE broadcast_recipients SET retry_generation=retry_generation+1, whatsapp_message_id=NULL
      WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid
        AND status='failed' AND whatsapp_message_id IS NOT NULL AND outcome_uncertain_at IS NULL
        -- Meta's final refusals for a person and our own skips (lib/whatsapp/send-refusal-codes) are not retried.
        AND (error_code IS NULL OR error_code NOT IN (${Prisma.join([...FINAL_RECIPIENT_CODES])}))
        AND (${skipped}::uuid IS NULL OR variant_id IS DISTINCT FROM ${skipped}::uuid)
        AND (COALESCE(whatsapp_config_id, (SELECT b.whatsapp_config_id FROM broadcasts b WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid)) = ANY(${out}::uuid[])) IS NOT TRUE`;
  }, getWorkerPrisma());
}

/**
 * Move a campaign into `sending` for a dispatch pass. False when it was
 * cancelled or paused, or is scheduled for later; the caller then sends nothing.
 *
 * `templateIds`: the templates the pass will send. They are locked first, as createCampaign does, because "Retry failed"
 * starts a finished campaign, which does not hold up a template's delete (template-delete-job.ts): either that job sees
 * the campaign sending and stops, or this finds the template gone and nothing is sent.
 *
 * `retry`: a pass of failed people only. The others of a campaign that waits for the next day (backlog 79) still wait then.
 */
export async function claimBroadcastStart(accountId: string, broadcastId: string, templateIds: readonly string[] = [], retry = false): Promise<boolean> {
  const wanted = [...new Set(templateIds)];
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    if (wanted.length) {
      const kept = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM message_templates
        WHERE account_id=${accountId}::uuid AND id = ANY(${wanted}::uuid[]) ORDER BY id FOR SHARE`;
      if (kept.length < wanted.length) {
        console.warn('[broadcasts] not started: its template was deleted', { broadcastId });
        return false;
      }
    }
    const waits = Prisma.sql`${retry}::boolean AND waiting_reason='daily_limit' AND waiting_until > ${new Date()}`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET status='sending', waiting_until=CASE WHEN ${waits} THEN waiting_until END,
        waiting_reason=CASE WHEN ${waits} THEN waiting_reason END, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND status NOT IN ('cancelled','paused')
        AND (status<>'scheduled' OR scheduled_at<=now())
      RETURNING id`;
    return rows.length > 0;
  }, getWorkerPrisma());
}

/** Stored on the people of a campaign whose template was deleted before the send started. */
export const TEMPLATE_DELETED_MESSAGE = 'Not sent: the template of this campaign was deleted before the send started';
const DELETED_TEMPLATE_BATCH = 1000;

/**
 * After claimBroadcastStart answered false, under the delivery lock: when a planned template is gone, fail the pending
 * people who would have got it (only with `pending`: a "Retry failed" pass leaves them to their own pass), so the campaign
 * does not wait for ever. Nothing is sent. A person whose earlier send is still open waits for reconciliation instead.
 * The caller settles the campaign. Null, with nothing changed, when no template is gone, when the campaign is paused,
 * cancelled or scheduled for later, or when it had already finished with nobody pending.
 * `left`: people are still pending, for example those of an A/B version whose template exists.
 */
export async function failDeletedTemplatePeople(accountId: string, broadcastId: string,
  planned: readonly { templateId: string; versionId: string | null }[],
  options: { pending: boolean; assertLease: () => void }): Promise<{ left: boolean } | null> {
  if (!planned.length) return null;
  const inTenant = <T>(run: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, run, getWorkerPrisma());
  // Same key shape as cancelRemainingBroadcast (pause.ts): the intent of each person's send.
  const prefix = `${accountId}:broadcast:${broadcastId}:`;
  const { gone, open } = await inTenant(async (tx) => {
    const kept = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM message_templates
      WHERE account_id=${accountId}::uuid AND id = ANY(${planned.map((p) => p.templateId)}::uuid[])`;
    const gone = planned.filter((p) => !kept.some((row) => row.id === p.templateId));
    if (!gone.length || !options.pending) return { gone, open: [] };
    const open = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT r.id::text AS id FROM outbound_intents o
      JOIN broadcast_recipients r ON r.id::text = split_part(substr(o.idempotency_key, ${prefix.length + 1}::int), ':', 1)
      WHERE o.account_id=${accountId}::uuid AND o.idempotency_key LIKE ${likePrefix(prefix)}
        AND o.idempotency_key NOT LIKE '%:form-sessions' AND o.status IN ('pending','dispatching','unknown','accepted')
        AND r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='pending'`;
    return { gone, open };
  });
  if (!gone.length) return null;
  const own = gone.some((p) => p.versionId === null);
  const versions = gone.flatMap((p) => (p.versionId ? [p.versionId] : []));
  const openIds = open.map((row) => row.id);
  for (;;) {
    options.assertLease();
    const step = await inTenant(async (tx) => {
      // The same rule as the claim, read under the row lock: a Pause or Cancel in between wins.
      const [campaign] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM broadcasts
        WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND status NOT IN ('cancelled','paused')
          AND (status<>'scheduled' OR scheduled_at<=now()) FOR UPDATE`;
      if (!campaign) return null;
      const failed = options.pending ? await tx.$queryRaw<{ id: string }[]>`
        UPDATE broadcast_recipients SET status='failed', error_code=NULL,
          error_message=CASE WHEN id = ANY(${openIds}::uuid[]) THEN ${UNCERTAIN_SEND_MESSAGE} ELSE ${TEMPLATE_DELETED_MESSAGE} END,
          outcome_uncertain_at=CASE WHEN id = ANY(${openIds}::uuid[]) THEN now() END
        WHERE account_id=${accountId}::uuid AND id IN (SELECT r.id FROM broadcast_recipients r
          WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='pending'
            AND ((r.variant_id IS NULL AND ${own}) OR r.variant_id = ANY(${versions}::uuid[]))
          LIMIT ${DELETED_TEMPLATE_BATCH})
        RETURNING id::text AS id` : [];
      if (campaign.status !== 'sending') {
        if (!failed.length) return null;
        await tx.$executeRaw`UPDATE broadcasts SET status='sending', updated_at=now()
          WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
      }
      if (campaignFailureTagEnabled()) await syncFailedTag(tx, accountId, failed.map((row) => row.id), 'failed');
      const left = await tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcast_recipients
        WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND status='pending' LIMIT 1`;
      return { more: failed.length === DELETED_TEMPLATE_BATCH, left: left.length > 0 };
    });
    if (!step) return null;
    if (!step.more) return { left: step.left };
  }
}

/** 404 when the campaign is not in this workspace, so a foreign id is answered like an unknown one. */
async function assertBroadcastInWorkspace(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<void> {
  const found = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  if (!found.length) throw new AuthError('Broadcast unavailable', 404, 'not_found');
}

/**
 * Cancel a campaign that has not started. False when it is not (or no longer)
 * scheduled; throws a 404 AuthError when it is not in this workspace.
 */
export async function cancelScheduledBroadcast(scope: TenantContext, broadcastId: string): Promise<boolean> {
  return withTenant(scope, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET status='cancelled', updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status='scheduled' RETURNING id`;
    if (!rows.length) {
      await assertBroadcastInWorkspace(tx, scope.accountId, broadcastId);
      return false;
    }
    // Tidy the waiting job; the dispatcher would also skip a cancelled campaign.
    await tx.$executeRaw`UPDATE jobs SET status='done', updated_at=now()
      WHERE tenant_id=${scope.accountId}::uuid AND dedupe_key=${initialJob(broadcastId)} AND status='pending'`;
    return true;
  }, getWorkerPrisma());
}

/**
 * A WhatsApp campaign may not be started or (re)scheduled on a template Meta paused, disabled or
 * rejected: every send would be refused. 409 template_unavailable with the reason.
 */
async function assertCampaignTemplateUsable(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ status: string | null }[]>`
    SELECT t.status FROM broadcasts b
    JOIN message_templates t ON t.account_id=b.account_id AND t.name=b.template_name
      AND t.language IS NOT DISTINCT FROM b.template_language
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.channel='whatsapp'
    ORDER BY t.updated_at DESC NULLS LAST LIMIT 1`;
  if (templateUnavailable(row) || await versionTemplateUnavailable(tx, accountId, broadcastId))
    throw new AuthError('This campaign\'s template is paused, disabled or rejected in Meta, so it cannot be sent. Wait for Meta to approve it again, or duplicate the campaign with an approved template.', 409, 'template_unavailable');
}

/** What Send now does with a scheduled campaign, from its initial job and its workspace (pure; unit-tested). */
export type SendNowPlan =
  | { kind: 'move' }
  | { kind: 'requeue' }
  | { kind: 'insert' }
  | { kind: 'refuse'; code: 'already_starting' | 'workspace_held' | 'job_missing'; message: string };

export function planSendNow(input: {
  /** The initial job's status, or null when the row is gone (data retention removes finished jobs). */
  jobStatus: string | null;
  /** The workspace is suspended (billing), admin-suspended or closing: the dispatcher would hold it again. */
  held: boolean;
  /** A new job can be written without losing anything the old one carried (no header media to restore). */
  canRebuildJob: boolean;
}): SendNowPlan {
  if (input.held) {
    return { kind: 'refuse', code: 'workspace_held', message: 'Campaigns are on hold while this workspace is suspended; it sends once the workspace is active again' };
  }
  if (input.jobStatus === 'pending') return { kind: 'move' };
  // The job finished without starting the campaign (it was held then), so it is queued again: still one job.
  if (input.jobStatus === 'done' || input.jobStatus === 'failed') return { kind: 'requeue' };
  if (input.jobStatus !== null) return { kind: 'refuse', code: 'already_starting', message: 'This campaign is already starting' };
  if (input.canRebuildJob) return { kind: 'insert' };
  return {
    kind: 'refuse', code: 'job_missing',
    message: 'This campaign can no longer be started from its schedule; duplicate it to send it now',
  };
}

/**
 * Start a scheduled campaign now: its time and its initial job move to now, in
 * one transaction, so the same single job sends it (never a second one). A
 * campaign whose job already ran without starting it (held while the workspace
 * was suspended) gets that job queued again; one whose job row is gone gets a
 * new one under the same dedupe key when nothing the old job carried would be
 * lost (Instagram, SMS, or a template without header media). Refused while the job
 * is running, while the workspace is held, or when it is not scheduled.
 */
export async function startScheduledNow(scope: TenantContext, broadcastId: string): Promise<void> {
  await withTenant(scope, async (tx) => {
    // Starting a campaign needs campaigns on the plan (cancelling never does).
    assertFeature(await getEntitlements(tx, scope.accountId), 'broadcasts');
    const rows = await tx.$queryRaw<{ id: string; channel: string; template_name: string; template_language: string | null }[]>`
      UPDATE broadcasts SET scheduled_at=now(), updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status='scheduled'
      RETURNING id, channel, template_name, template_language`;
    if (!rows.length) {
      await assertBroadcastInWorkspace(tx, scope.accountId, broadcastId);
      throw new AuthError('Only scheduled campaigns can be started now', 409, 'not_scheduled');
    }
    await assertStoredCampaignNumbers(tx, scope, broadcastId);
    await assertCampaignTemplateUsable(tx, scope.accountId, broadcastId);
    // Locked so a worker cannot claim the job between this read and the update below.
    const [job] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM jobs WHERE tenant_id=${scope.accountId}::uuid AND dedupe_key=${initialJob(broadcastId)} FOR UPDATE`;
    const [hold] = await tx.$queryRaw<{ held: boolean }[]>`
      SELECT (EXISTS (SELECT 1 FROM account_subscriptions s WHERE s.account_id=${scope.accountId}::uuid AND s.status='suspended')
        OR EXISTS (SELECT 1 FROM account_lifecycle l WHERE l.account_id=${scope.accountId}::uuid AND l.status IN ('admin_suspended','closing'))) AS held`;
    const jobStatus = job?.status ?? null;
    let canRebuildJob = false;
    if (jobStatus === null) {
      if (rows[0].channel === 'instagram' || rows[0].channel === 'sms') canRebuildJob = true;
      else {
        // The old job may have carried header media chosen at creation; only a template without media can be rebuilt.
        const [template] = await tx.$queryRaw<{ header_type: string | null }[]>`
          SELECT header_type FROM message_templates
          WHERE account_id=${scope.accountId}::uuid AND name=${rows[0].template_name}
            AND language IS NOT DISTINCT FROM ${rows[0].template_language}
          ORDER BY updated_at DESC NULLS LAST LIMIT 1`;
        canRebuildJob = Boolean(template) && !['IMAGE', 'VIDEO', 'DOCUMENT'].includes((template.header_type ?? '').toUpperCase());
      }
    }
    const plan = planSendNow({ jobStatus, held: hold?.held === true, canRebuildJob });
    if (plan.kind === 'refuse') throw new AuthError(plan.message, 409, plan.code);
    if (plan.kind === 'move') {
      await tx.$executeRaw`UPDATE jobs SET run_at=now(), updated_at=now()
        WHERE tenant_id=${scope.accountId}::uuid AND dedupe_key=${initialJob(broadcastId)} AND status='pending'`;
    } else if (plan.kind === 'requeue') {
      await tx.$executeRaw`UPDATE jobs SET status='pending', run_at=now(), attempts=0, lease_until=NULL, lease_token=NULL,
          last_error=NULL, updated_at=now()
        WHERE tenant_id=${scope.accountId}::uuid AND dedupe_key=${initialJob(broadcastId)} AND status IN ('done','failed')`;
    } else {
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
        VALUES('broadcast.dispatch',${scope.accountId}::uuid,${JSON.stringify({ broadcastId, scope: 'pending' })}::jsonb,${initialJob(broadcastId)},now())`;
    }
  }, getWorkerPrisma());
}

/** Move a scheduled campaign to a new time; refused once its job has started. */
export async function rescheduleBroadcast(scope: TenantContext, broadcastId: string, value: unknown, now = new Date()): Promise<void> {
  const chosen = parseSchedule(typeof value === 'string' ? value : undefined, now);
  if (!chosen) throw new AuthError('Choose a new time', 400, 'campaign_input');
  await withTenant(scope, async (tx) => {
    // Moving a schedule needs campaigns and scheduled campaigns on the plan, as creating one does.
    const plan = await getEntitlements(tx, scope.accountId);
    assertFeature(plan, 'broadcasts');
    assertFeature(plan, 'campaign_scheduling');
    // With a time per person (backlog 92) only the day counts, as in createCampaign.
    const [own] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcasts WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND send_time_mode IS NOT NULL`;
    const at = own ? startOfChosenDay(chosen, await workspaceTimezone(tx, scope.accountId), now) : chosen;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE broadcasts SET scheduled_at=${at}, updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND status='scheduled' RETURNING id`;
    if (!rows.length) {
      await assertBroadcastInWorkspace(tx, scope.accountId, broadcastId);
      throw new AuthError('Only scheduled campaigns can be rescheduled', 409, 'conflict');
    }
    await assertStoredCampaignNumbers(tx, scope, broadcastId);
    await assertCampaignTemplateUsable(tx, scope.accountId, broadcastId);
    const moved = await tx.$executeRaw`UPDATE jobs SET run_at=${at}, updated_at=now()
      WHERE tenant_id=${scope.accountId}::uuid AND dedupe_key=${initialJob(broadcastId)} AND status='pending'`;
    // The job is already running: the campaign is starting and can no longer move.
    if (!moved) throw new AuthError('This campaign is already starting', 409, 'conflict');
  }, getWorkerPrisma());
}
