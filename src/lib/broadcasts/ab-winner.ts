/**
 * The held-back part of an A/B campaign (v1.4-m). Server only.
 *
 * createCampaign leaves a share of the people 'held' (broadcast_recipients) and stores the choices in
 * broadcast_ab_holdouts. Once everyone in the sample has been sent to, the campaign stays 'sending' and waits; then the
 * 'broadcast.ab_decide' job, or a member, releases the held people to one version. Releasing is one guarded state
 * change, and a held person has no version until then, so nobody is released twice or gets both versions.
 *
 * Lock order: the broadcasts row, then the hold-out row. broadcast-core loads this file lazily (it is reached from here too).
 * The switch is read at creation and by the routes only: a campaign already waiting is still decided with it off.
 */
import { Prisma } from '@prisma/client';
import { AuthError } from '@/lib/auth/errors';
import { assertFeature, getEntitlements } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';
import { notifyAbChoiceNeeded } from '@/lib/notifications/emit';
import { CAMPAIGN_SEND_EXTRAS_KEY, parseCampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import { abResults, type AbVersionResult } from './ab-results';
import { assertStoredCampaignNumbers } from './number-access';
import { broadcastDispatchable } from './schedule';

export type AbMetric = 'read' | 'click' | 'reply';
export type AbChoiceReason = 'small_sample' | 'template_unavailable' | 'offer_ended';
export interface AbCounts { recipients: number; delivered: number; hits: number }
/** The figures a decision was made on. Counts only. */
export interface AbDecision { tie: boolean; a: AbCounts; b: AbCounts }
export interface AbHoldout {
  percent: number;
  metric: AbMetric;
  wait_hours: number;
  state: 'sampling' | 'waiting' | 'needs_choice' | 'released';
  decide_at: Date | null;
  choice_reason: AbChoiceReason | null;
  /** People still held back. */
  held: number;
  winner: 'A' | 'B' | null;
  decided_by: 'auto' | 'manual' | null;
  result: AbDecision | null;
}

const HELD_RETRY_MS = 60 * 60_000;

const HITS: Record<AbMetric, (v: Pick<AbVersionResult, 'read' | 'replied' | 'clicks'>) => number> = {
  read: (v) => v.read, reply: (v) => v.replied, click: (v) => v.clicks ?? 0,
};

/**
 * The version with the higher rate (hits out of delivered); an equal rate goes to A. No winner when a version has too
 * few people (`few`, the results card's own rule) or nothing delivered: then a person chooses.
 */
export function pickWinner(
  metric: AbMetric, versions: Pick<AbVersionResult, 'recipients' | 'delivered' | 'read' | 'replied' | 'clicks'>[], few: boolean,
): { winner: 'A' | 'B' | null; result: AbDecision } {
  const [a, b] = versions.map((v): AbCounts => ({ recipients: v.recipients, delivered: v.delivered, hits: HITS[metric](v) }));
  const enough = !few && a.delivered > 0 && b.delivered > 0;
  const rateA = a.hits * b.delivered, rateB = b.hits * a.delivered;
  return { winner: enough ? (rateB > rateA ? 'B' : 'A') : null, result: { tie: enough && rateA === rateB, a, b } };
}

interface HoldoutRow { state: AbHoldout['state']; metric: AbMetric; split_at: number }

/** Locks the campaign, then its hold-out. Null when either is missing in this workspace. */
async function lock(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<(HoldoutRow & { status: string }) | null> {
  const [campaign] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid FOR UPDATE`;
  if (!campaign) return null;
  const [row] = await tx.$queryRaw<HoldoutRow[]>`
    SELECT state, metric, split_at::int AS split_at FROM broadcast_ab_holdouts
    WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid FOR UPDATE`;
  return row ? { ...row, status: campaign.status } : null;
}

/**
 * Called when a pass leaves nobody pending while people are still held: starts the wait once and makes sure its timer
 * is queued. A timer that fired while the campaign was paused is queued again, so Resume restores it.
 */
export async function beginAbWait(accountId: string, broadcastId: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const row = await lock(tx, accountId, broadcastId);
    if (!row || row.status !== 'sending' || (row.state !== 'sampling' && row.state !== 'waiting')) return;
    if (row.state === 'sampling')
      await tx.$executeRaw`UPDATE broadcast_ab_holdouts SET state='waiting', decide_at=now() + make_interval(hours => wait_hours::int)
        WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid`;
    await tx.$executeRaw`
      INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      SELECT 'broadcast.ab_decide', account_id, ${JSON.stringify({ broadcastId })}::jsonb, ${`broadcast:${broadcastId}:ab_decide`}, greatest(decide_at, now())
      FROM broadcast_ab_holdouts WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid
      ON CONFLICT (dedupe_key) DO UPDATE SET status='pending', run_at=EXCLUDED.run_at, attempts=0, lease_until=NULL, lease_token=NULL,
        last_error=NULL, updated_at=now()
      WHERE jobs.status IN ('done','failed')`;
  }, getWorkerPrisma());
}

type Release = { released: number } | { refused: 'template_unavailable' | 'offer_ended' | 'already_released' };

/**
 * Give every held person one version and queue the pass that sends to them. The campaign and its hold-out are locked by
 * the caller. Opt-outs, blocks and the send window are checked by that pass, as for any campaign.
 */
async function releaseHeld(tx: TenantTransaction, scope: TenantContext, broadcastId: string, input: {
  winner: 'A' | 'B'; by: 'auto' | 'manual'; splitAt: number; result: AbDecision;
}): Promise<Release> {
  const { accountId } = scope;
  const isA = input.winner === 'A';
  const [version] = await tx.$queryRaw<{ id: string; template_variables: Record<string, unknown> | null; status: string | null }[]>`
    SELECT v.id::text AS id, v.template_variables, (SELECT m.status FROM message_templates m WHERE m.account_id=v.account_id
      AND m.name=v.template_name AND m.language IS NOT DISTINCT FROM v.template_language
      ORDER BY m.updated_at DESC NULLS LAST LIMIT 1) AS status
    FROM broadcast_variants v
    WHERE v.account_id=${accountId}::uuid AND v.broadcast_id=${broadcastId}::uuid AND v.position=${isA ? 0 : 1}::smallint`;
  if (version?.status !== 'APPROVED') return { refused: 'template_unavailable' };
  if (!parseCampaignSendExtras(version.template_variables?.[CAMPAIGN_SEND_EXTRAS_KEY]).ok) return { refused: 'offer_ended' };

  // The guard: one release, whoever asks first.
  const claimed = await tx.$queryRaw<{ broadcast_id: string }[]>`
    UPDATE broadcast_ab_holdouts SET state='released', winner_variant_id=${version.id}::uuid, decided_by=${input.by},
      result=${JSON.stringify(input.result)}::jsonb, released_at=now()
    WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND state IN ('waiting','needs_choice')
    RETURNING broadcast_id`;
  if (!claimed.length) return { refused: 'already_released' };

  // Contacts merged during the wait: one who is in the sample too, or is held twice without repeated CSV rows being
  // allowed, would get a second message. Cancelled, not failed, so "Retry failed" never sends it either.
  await tx.$executeRaw`
    UPDATE broadcast_recipients r SET status='cancelled', template_params='[]'::jsonb
    FROM (SELECT h.id, row_number() OVER (PARTITION BY h.contact_id ORDER BY h.id) AS n FROM broadcast_recipients h
      WHERE h.account_id=${accountId}::uuid AND h.broadcast_id=${broadcastId}::uuid AND h.status='held' AND h.contact_id IS NOT NULL) d
    WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.id=d.id AND (
      EXISTS (SELECT 1 FROM broadcast_recipients s WHERE s.account_id=r.account_id AND s.broadcast_id=r.broadcast_id
        AND s.contact_id=r.contact_id AND s.status<>'held')
      OR (d.n>1 AND NOT EXISTS (SELECT 1 FROM broadcasts b WHERE b.account_id=r.account_id AND b.id=r.broadcast_id
        AND b.audience_filter->>'allowDuplicates'='true')))`;
  // template_params holds A's values, then B's (create-campaign): keep the winner's.
  const released = await tx.$executeRaw`
    UPDATE broadcast_recipients r SET status='pending', variant_id=${version.id}::uuid,
      template_params=COALESCE((SELECT jsonb_agg(p.v ORDER BY p.n) FROM jsonb_array_elements(r.template_params) WITH ORDINALITY p(v,n)
        WHERE (p.n <= ${input.splitAt}::int) = ${isA}), '[]'::jsonb)
    WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='held'`;
  // The gates before a pass read the campaign's own template, so from now on that is the winner's.
  const template = isA ? Prisma.empty : Prisma.sql`, template_name=v.template_name, template_language=v.template_language, template_variables=v.template_variables`;
  await tx.$executeRaw(Prisma.sql`
    UPDATE broadcasts b SET status='sending', paused_at=NULL, pause_reason=NULL, updated_at=now()${template}
    FROM broadcast_variants v
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND v.account_id=b.account_id AND v.broadcast_id=b.id AND v.id=${version.id}::uuid`);
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES('broadcast.dispatch',${accountId}::uuid,${JSON.stringify({ broadcastId, scope: 'pending' })}::jsonb,${`broadcast:${broadcastId}:ab_release`},now())`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${input.by === 'manual' ? scope.userId ?? null : null}::uuid,'campaigns.ab_released',${broadcastId},
      ${JSON.stringify({ broadcast_id: broadcastId, winner: input.winner, decided_by: input.by, released })}::jsonb)`;
  return { released };
}

/**
 * A suspended workspace, or a plan without campaigns: nothing else would ask again after reactivation, so the timer does.
 * A paused or cancelled campaign is not 'sending' and gets no new timer here.
 */
async function retryWhileHeld(accountId: string, broadcastId: string, jobId: string): Promise<void> {
  const waiting = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM broadcasts b JOIN broadcast_ab_holdouts h ON h.account_id=b.account_id AND h.broadcast_id=b.id
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.status='sending' AND h.state='waiting'`, getWorkerPrisma());
  if (waiting.length) await enqueueJob('broadcast.ab_decide', { broadcastId }, {
    tenantId: accountId, runAt: new Date(Date.now() + HELD_RETRY_MS),
    // beginAbWait queues the first timer again with the same id, so an earlier hold's timer may have this key.
    requeueCompleted: true, dedupeKey: `broadcast:${broadcastId}:ab_decide:${jobId}`,
  });
}

/**
 * The 'broadcast.ab_decide' job: release the held people to the better version, or ask a person to choose. Safe to run
 * twice. A paused campaign releases nothing (Resume queues the timer again); a held workspace is looked at again in an hour.
 */
export async function decideAbWinner(accountId: string, broadcastId: string, jobId: string): Promise<void> {
  if (!(await broadcastDispatchable(accountId, broadcastId))) return retryWhileHeld(accountId, broadcastId, jobId);
  const ask = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const row = await lock(tx, accountId, broadcastId);
    if (!row || row.status !== 'sending') return false;
    // A run that stopped between its commit and its alert: the alert's dedupe key keeps it to one.
    if (row.state === 'needs_choice') return true;
    if (row.state !== 'waiting') return false;
    const results = await abResults(tx, accountId, broadcastId);
    if (!results) return false;
    const { winner, result } = pickWinner(row.metric, results.versions, results.few);
    let reason: AbChoiceReason = 'small_sample';
    if (winner) {
      const outcome = await releaseHeld(tx, { accountId, role: 'owner' }, broadcastId, { winner, by: 'auto', splitAt: row.split_at, result });
      if (!('refused' in outcome) || outcome.refused === 'already_released') return false;
      reason = outcome.refused;
    }
    await tx.$executeRaw`UPDATE broadcast_ab_holdouts SET state='needs_choice', choice_reason=${reason}, result=${JSON.stringify(result)}::jsonb
      WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND state='waiting'`;
    return true;
  }, getWorkerPrisma());
  if (ask) await notifyAbChoiceNeeded(accountId, broadcastId);
}

const REFUSALS = {
  sample_sending: 'The first messages are still being sent. Choose a version once they are out.',
  already_released: 'The held back people already get a version. Reload the page.',
  not_active: 'This campaign is no longer running.',
  template_unavailable: 'Meta has not approved this version\'s template, so it cannot be sent. Choose the other version.',
  offer_ended: 'This version\'s offer has ended, so it cannot be sent. Choose the other version.',
} as const;
const refuse = (code: keyof typeof REFUSALS): never => { throw new AuthError(REFUSALS[code], 409, code); };

/** A member picks the version, at any time after the sample was sent; a paused campaign starts again with it. */
export async function chooseAbWinner(scope: TenantContext, broadcastId: string, winner: 'A' | 'B'): Promise<number> {
  return withTenant(scope, async (tx) => {
    await requireSendingAllowed(tx, scope.accountId);
    assertFeature(await getEntitlements(tx, scope.accountId), 'broadcasts');
    const row = await lock(tx, scope.accountId, broadcastId);
    if (!row) throw new AuthError('Campaign unavailable', 404, 'not_found');
    await assertStoredCampaignNumbers(tx, scope, broadcastId);
    if (row.state === 'released') return refuse('already_released');
    if (row.status === 'scheduled') return refuse('sample_sending');
    if (row.status !== 'sending' && row.status !== 'paused') return refuse('not_active');
    if (row.state === 'sampling') return refuse('sample_sending');
    const results = await abResults(tx, scope.accountId, broadcastId);
    if (!results) throw new AuthError('Campaign unavailable', 404, 'not_found');
    const { result } = pickWinner(row.metric, results.versions, results.few);
    const outcome = await releaseHeld(tx, scope, broadcastId, { winner, by: 'manual', splitAt: row.split_at, result });
    return 'refused' in outcome ? refuse(outcome.refused) : outcome.released;
  }, getWorkerPrisma());
}

/** The hold-out for the campaign page; null for a campaign without one. Run it inside withTenant. */
export async function abHoldout(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<AbHoldout | null> {
  const [row] = await tx.$queryRaw<AbHoldout[]>`
    SELECT h.hold_percent::int AS percent, h.metric, h.wait_hours::int AS wait_hours, h.state, h.decide_at, h.choice_reason, h.decided_by, h.result,
      CASE v.position WHEN 0 THEN 'A' WHEN 1 THEN 'B' END AS winner,
      (SELECT count(*)::int FROM broadcast_recipients r WHERE r.account_id=h.account_id AND r.broadcast_id=h.broadcast_id AND r.status='held') AS held
    FROM broadcast_ab_holdouts h
    LEFT JOIN broadcast_variants v ON v.account_id=h.account_id AND v.broadcast_id=h.broadcast_id AND v.id=h.winner_variant_id
    WHERE h.account_id=${accountId}::uuid AND h.broadcast_id=${broadcastId}::uuid`;
  return row ?? null;
}
