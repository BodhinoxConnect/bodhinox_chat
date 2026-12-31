// ============================================================
// Campaign cost cap (ie-e, CAMPAIGN_COST_CAP_ENABLED): an optional cap in rupees per campaign and per calendar month.
//
// The dispatch pass claims the estimated cost of the next few people before sending to them (claimCampaignCost). Check
// and claim are one transaction behind one advisory lock per workspace, so two workers or two campaigns cannot both
// take the last of a cap. The code here only stops a pass or pauses a campaign: it never sends, re-sends or resumes.
//
// An estimate, never a bill: prices are the INR rows of the rate card (paise), Meta's invoice is the record.
//   - every message handed to the send step counts, also one Meta later refuses or whose outcome is unclear, and a person
//     claimed ahead who is then skipped by the weekly limit: a cap can pause early (well before the real cost when that limit skips many), never late;
//   - a person is counted once for good (broadcast_recipients.cost_claimed_minor), whatever is retried later;
//   - no price (unknown country, no phone number, empty rate card) is "unpriced", never 0: while a cap is active such a
//     person pauses the campaign, unless an admin allowed sending them uncounted.
// Amounts are held in 1/10000 paise as integers, the precision of rate_cards.price_minor, so sums never drift.
// Months are calendar months in Asia/Kolkata.
//
// Must not import create-campaign.ts or analytics/campaign-cost.ts: both would close an import circle.
// ============================================================

import { Prisma } from '@prisma/client';

import { countryForPhone, listRateCards, type RateCard } from '@/lib/analytics/rate-card';
import { campaignIdUsableSql, campaignUsable } from '@/lib/analytics/usable-channels';
import { AuthError } from '@/lib/auth/errors';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { FINAL_RECIPIENT_CODES } from '@/lib/whatsapp/send-refusal-codes';
import {
  COST_CAP_CURRENCY, costRateCategory, type CampaignCostStatus, type CostCapHit, type CostRateCategory, type WorkspaceCost,
} from './cost-cap-flag';

export { COST_CAP_CURRENCY, COST_CAP_LIMITS, type CostCapHit } from './cost-cap-flag';

/** Paise (number, or numeric/bigint as text) to integer 1/10000 paise. */
const toUnits = (minor: number | string): number => Math.round(Number(minor) * 1e4);
const toMinor = (units: number): number => units / 1e4;
const capUnits = (minor: string | null | undefined): number | null => (minor == null ? null : toUnits(minor));

/** The current month, as campaign_cost_spend stores it. */
const MONTH = Prisma.sql`date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata')::date`;

export interface CapState {
  campaignCap: number | null;
  campaignSpent: number;
  monthCap: number | null;
  monthSpent: number;
  unpricedAllowed: boolean;
}

/**
 * How many leading people may be sent to within the caps, and what to record for them. Amounts in 1/10000 paise.
 * Exactly reaching a cap is allowed, passing it is not. People already claimed go through free.
 */
export function grantWithinCaps(state: CapState, items: { id: string; units: number | null; claimed: boolean }[]):
  { granted: number; claims: { id: string; units: number }[]; unpriced: number; hit: CostCapHit | null } {
  const claims: { id: string; units: number }[] = [];
  let { campaignSpent, monthSpent } = state;
  let granted = 0, unpriced = 0;
  const stop = (hit: CostCapHit | null) => ({ granted, claims, unpriced, hit });
  for (const item of items) {
    if (!item.claimed) {
      if (item.units === null) {
        if ((state.campaignCap !== null || state.monthCap !== null) && !state.unpricedAllowed) return stop('unpriced');
        claims.push({ id: item.id, units: 0 });
        unpriced++;
      } else {
        if (state.campaignCap !== null && campaignSpent + item.units > state.campaignCap) return stop('campaign');
        if (state.monthCap !== null && monthSpent + item.units > state.monthCap) return stop('month');
        campaignSpent += item.units;
        monthSpent += item.units;
        claims.push({ id: item.id, units: item.units });
      }
    }
    granted++;
  }
  return stop(null);
}

/** The INR list price of one message to this number, in 1/10000 paise; null when there is none. */
export function priceUnits(cards: RateCard[], category: string | null | undefined, phone: string): number | null {
  const country = countryForPhone(phone);
  const rate = costRateCategory(category);
  const card = cards.find((c) => c.category === rate && c.countryCode === country && c.currency === COST_CAP_CURRENCY);
  return card ? toUnits(card.priceMinor) : null;
}

/** Whether any INR price is loaded for a template of this category. */
export async function inrPriceExists(tx: TenantTransaction, category: string | null | undefined): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM rate_cards WHERE category=${costRateCategory(category)} AND currency=${COST_CAP_CURRENCY} LIMIT 1`;
  return rows.length > 0;
}

type UpcomingRecipient = { recipientRowId: string; phone: string; versionId?: string | null };

/** deliverBroadcast's `claimCost` for one pass; `categoryFor` gives the template category of a person's A/B version. */
export async function makeCostClaimer(accountId: string, broadcastId: string,
  categoryFor: (versionId?: string | null) => string | null | undefined): Promise<(chunk: UpcomingRecipient[]) => Promise<number>> {
  const cards = await listRateCards({ currency: COST_CAP_CURRENCY }, getWorkerPrisma());
  return (chunk) => claimCampaignCost(accountId, broadcastId,
    chunk.map((r) => ({ id: r.recipientRowId, units: priceUnits(cards, categoryFor(r.versionId), r.phone) })));
}

/** Fixed English, like haltCampaigns: names a campaign, never a person. */
function describePause(hit: CostCapHit, name: string): string {
  const pending = 'The people not sent to yet stay pending.';
  if (hit === 'campaign')
    return `"${name}" reached its cost cap (estimated from Meta's list prices). ${pending} Raise or remove the cap on the campaign page, then press Resume.`;
  if (hit === 'month')
    return `"${name}" reached the workspace's monthly campaign cost limit (estimated from Meta's list prices). ${pending} ` +
      'Raise the limit on the Campaigns page or wait for the next month, then press Resume.';
  return `"${name}" has a cost cap, but there is no message price for the next person's country. ${pending} ` +
    'An admin can allow sending them uncounted on the campaign page, or remove the cap; then press Resume.';
}

/**
 * Claims the estimated cost of the next people of a campaign and returns how many of them, from the first, may be sent
 * to. 0: the campaign was paused by a cap here, or is no longer sending. `units` is each person's price (null: none).
 *
 * LOCK ORDER (do not change): the advisory lock, then recipient rows, then the spend row. The broadcasts row is written
 * only when nothing was granted, so no recipient row is held then. Never lock it first: "Cancel remaining" locks the
 * campaign then its pending people, and a status webhook locks a person then the campaign (trigger).
 */
export async function claimCampaignCost(accountId: string, broadcastId: string, items: { id: string; units: number | null }[]): Promise<number> {
  const result = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`campaign-cost:${accountId}`}, 0))`;
    const [campaign] = await tx.$queryRaw<{ status: string; cap: string | null; cost_unpriced_allowed: boolean }[]>`
      SELECT status, cost_cap_minor::text AS cap, cost_unpriced_allowed FROM broadcasts
      WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
    if (campaign?.status !== 'sending') return { granted: 0, paused: null };
    const [settings] = await tx.$queryRaw<{ cap: string | null }[]>`
      SELECT monthly_cap_minor::text AS cap FROM campaign_cost_settings WHERE account_id=${accountId}::uuid`;
    const [spent] = await tx.$queryRaw<{ month: string; campaign: string; workspace: string }[]>`
      SELECT m.month::text AS month,
        (SELECT coalesce(sum(s.claimed_minor),0)::text FROM campaign_cost_spend s
          WHERE s.account_id=${accountId}::uuid AND s.broadcast_id=${broadcastId}::uuid) AS campaign,
        (SELECT coalesce(sum(s.claimed_minor),0)::text FROM campaign_cost_spend s
          WHERE s.account_id=${accountId}::uuid AND s.month=m.month) AS workspace
      FROM (SELECT ${MONTH} AS month) m`;
    const claimed = new Set((await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM broadcast_recipients
      WHERE account_id=${accountId}::uuid AND broadcast_id=${broadcastId}::uuid AND cost_claimed_minor IS NOT NULL
        AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(items.map((i) => i.id))}::jsonb))`).map((r) => r.id));
    const { granted, claims, unpriced, hit } = grantWithinCaps({
      campaignCap: capUnits(campaign.cap), campaignSpent: toUnits(spent.campaign),
      monthCap: capUnits(settings?.cap), monthSpent: toUnits(spent.workspace),
      unpricedAllowed: campaign.cost_unpriced_allowed,
    }, items.map((i) => ({ ...i, claimed: claimed.has(i.id) })));
    if (claims.length) {
      await tx.$executeRaw`
        UPDATE broadcast_recipients r SET cost_claimed_minor=v.cost
        FROM jsonb_to_recordset(${JSON.stringify(claims.map((c) => ({ id: c.id, cost: toMinor(c.units) })))}::jsonb) AS v(id uuid, cost numeric)
        WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.id=v.id AND r.cost_claimed_minor IS NULL`;
      const total = toMinor(claims.reduce((sum, c) => sum + c.units, 0));
      await tx.$executeRaw`
        INSERT INTO campaign_cost_spend(account_id,month,broadcast_id,claimed_minor,messages,unpriced)
        VALUES(${accountId}::uuid,${spent.month}::date,${broadcastId}::uuid,${total.toFixed(4)}::numeric,${claims.length}::int,${unpriced}::int)
        ON CONFLICT (account_id,month,broadcast_id) DO UPDATE SET
          claimed_minor=campaign_cost_spend.claimed_minor+EXCLUDED.claimed_minor,
          messages=campaign_cost_spend.messages+EXCLUDED.messages,
          unpriced=campaign_cost_spend.unpriced+EXCLUDED.unpriced, updated_at=now()`;
    }
    return { granted, paused: granted === 0 && hit && await pauseForCost(tx, accountId, broadcastId, hit) ? hit : null };
  }, getWorkerPrisma());
  if (result.paused) console.warn('[worker] broadcast paused by its cost cap', { broadcastId, hit: result.paused });
  return result.granted;
}

/** Pauses a sending campaign, with an audit row and one alert to owners and admins. False when it was no longer sending. */
async function pauseForCost(tx: TenantTransaction, accountId: string, broadcastId: string, hit: CostCapHit): Promise<boolean> {
  const [paused] = await tx.$queryRaw<{ name: string | null; paused_at: Date }[]>`
    UPDATE broadcasts SET status='paused', paused_at=now(), pause_reason='cost_cap', cost_cap_hit=${hit}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND status='sending'
    RETURNING name, paused_at`;
  if (!paused) return false;
  await audit(tx, { accountId }, 'campaigns.paused_by_cost_cap', broadcastId, { broadcast_id: broadcastId, hit });
  await createNotification(tx, {
    accountId,
    userIds: await workspaceAdmins(tx, accountId),
    event: 'usage_limit',
    title: 'Campaign paused: cost cap reached',
    body: describePause(hit, paused.name?.trim().slice(0, 120) || 'Your campaign'),
    link: `/broadcasts/${broadcastId}`,
    // One alert per pause.
    dedupeKey: `campaign-cost-cap:${broadcastId}:${paused.paused_at.getTime()}`,
  });
  return true;
}

async function audit(tx: TenantTransaction, scope: TenantContext, action: string, resourceId: string, metadata: Record<string, unknown>): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${scope.accountId}::uuid,${scope.userId ?? null}::uuid,${action},${resourceId},${JSON.stringify(metadata)}::jsonb)`;
}

/** The month's estimated spend, the workspace limit and which categories can be priced. */
export async function readWorkspaceCost(tx: TenantTransaction, accountId: string): Promise<WorkspaceCost> {
  const [row] = await tx.$queryRaw<{ cap: string | null; spent: string; messages: number; unpriced: number; rates: string[] }[]>`
    SELECT (SELECT monthly_cap_minor::text FROM campaign_cost_settings WHERE account_id=${accountId}::uuid) AS cap,
      coalesce(sum(s.claimed_minor),0)::text AS spent, coalesce(sum(s.messages),0)::int AS messages, coalesce(sum(s.unpriced),0)::int AS unpriced,
      ARRAY(SELECT DISTINCT category FROM rate_cards WHERE currency=${COST_CAP_CURRENCY}) AS rates
    FROM campaign_cost_spend s WHERE s.account_id=${accountId}::uuid AND s.month=${MONTH}`;
  const priced = (category: CostRateCategory) => row.rates.includes(category);
  return {
    monthly_cap_minor: row.cap === null ? null : Number(row.cap),
    month_spent_minor: Number(row.spent),
    month_messages: row.messages,
    month_unpriced: row.unpriced,
    rate_available: { marketing: priced('marketing'), utility: priced('utility'), authentication: priced('authentication') },
  };
}

/** Sets or clears the workspace's monthly limit, as the member (row-level security allows admins and owners only). */
export async function saveMonthlyCap(tx: TenantTransaction, scope: TenantContext, capMinor: number | null): Promise<void> {
  if (capMinor !== null && !(await inrPriceExists(tx, 'marketing')))
    throw new AuthError('A monthly limit cannot be set: no message prices are loaded', 400, 'cost_no_price');
  await tx.$executeRaw`
    INSERT INTO campaign_cost_settings(account_id,monthly_cap_minor,updated_by)
    VALUES(${scope.accountId}::uuid,${capMinor}::bigint,${scope.userId ?? null}::uuid)
    ON CONFLICT (account_id) DO UPDATE SET monthly_cap_minor=EXCLUDED.monthly_cap_minor, updated_by=EXCLUDED.updated_by, updated_at=now()`;
  await audit(tx, scope, 'campaigns.monthly_cost_cap_changed', scope.accountId, { monthly_cap_minor: capMinor });
}

/** The category of a campaign's own template `b`, as campaign-cost.ts reads it. */
const CAMPAIGN_CATEGORY = Prisma.sql`(SELECT t.category FROM message_templates t WHERE t.account_id=b.account_id AND t.name=b.template_name
  ORDER BY (t.language=b.template_language) DESC, t.updated_at DESC NULLS LAST LIMIT 1)`;

/** One campaign's estimated spend and caps; null when it is not in this workspace. */
export async function campaignCostStatus(scope: TenantContext, broadcastId: string): Promise<CampaignCostStatus | null> {
  return withTenant(scope, async (tx) => {
    const [row] = await tx.$queryRaw<{
      cap: string | null; hit: CostCapHit | null; allowed: boolean; category: string | null; spent: string; messages: number; unpriced: number;
    }[]>(Prisma.sql`
      SELECT b.cost_cap_minor::text AS cap, CASE WHEN b.pause_reason='cost_cap' THEN b.cost_cap_hit END AS hit,
        b.cost_unpriced_allowed AS allowed, ${CAMPAIGN_CATEGORY} AS category, s.spent, s.messages, s.unpriced
      FROM broadcasts b, LATERAL (
        SELECT coalesce(sum(claimed_minor),0)::text AS spent, coalesce(sum(messages),0)::int AS messages, coalesce(sum(unpriced),0)::int AS unpriced
        FROM campaign_cost_spend WHERE account_id=b.account_id AND broadcast_id=b.id) s
      WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid AND b.channel<>'sms' AND ${campaignIdUsableSql(scope.accountId, Prisma.sql`b.id`)}`);
    if (!row) return null; // An SMS campaign too: only WhatsApp prices are known.
    const month = await readWorkspaceCost(tx, scope.accountId);
    // Nothing priced yet and nothing that could be: "cannot estimate", never a zero.
    const unknown = row.messages > 0 ? row.unpriced >= row.messages : !month.rate_available[costRateCategory(row.category)];
    return {
      cap_minor: row.cap === null ? null : Number(row.cap),
      spent_minor: unknown ? null : Number(row.spent),
      messages: row.messages,
      unpriced: row.unpriced,
      hit: row.hit,
      unpriced_allowed: row.allowed,
      monthly_cap_minor: month.monthly_cap_minor,
      month_spent_minor: month.month_spent_minor,
    };
  });
}

/**
 * Changes the cap of a campaign that can still send, only when `capMinor` is given. `allowUnpriced` (admins; the route
 * checks) lets it send to people without a price, uncounted; also an API campaign, which has no cap of its own but
 * pauses at such a person under the monthly limit. Never changes the status: a paused campaign continues only when a member presses Resume.
 */
export async function setCampaignCostCap(scope: TenantContext, broadcastId: string, change: { capMinor?: number | null; allowUnpriced?: true }): Promise<void> {
  const { capMinor } = change;
  const hasCap = capMinor !== undefined;
  await withTenant(scope, async (tx) => {
    const [campaign] = await tx.$queryRaw<{ category: string | null }[]>(Prisma.sql`
      SELECT ${CAMPAIGN_CATEGORY} AS category FROM broadcasts b WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid`);
    // The answer is the campaign's figures, so changing it needs the same access as reading them.
    if (!campaign || !(await campaignUsable(tx, scope.accountId, broadcastId))) throw new AuthError('Broadcast unavailable', 404, 'not_found');
    if (hasCap && capMinor !== null && !(await inrPriceExists(tx, campaign.category)))
      throw new AuthError('A cost cap cannot be set: no message price is available for this template category', 400, 'cost_no_price');
    const changed = await tx.$executeRaw`
      UPDATE broadcasts SET cost_cap_minor=CASE WHEN ${hasCap}::boolean THEN ${capMinor ?? null}::bigint ELSE cost_cap_minor END,
        cost_unpriced_allowed=cost_unpriced_allowed OR ${change.allowUnpriced === true}, updated_at=now()
      WHERE account_id=${scope.accountId}::uuid AND id=${broadcastId}::uuid AND channel='whatsapp' AND (kind<>'api' OR NOT ${hasCap}::boolean)
        AND status IN ('scheduled','sending','paused')`;
    if (!changed) throw new AuthError('This campaign can no longer be changed', 409, 'conflict');
    await audit(tx, scope, 'campaigns.cost_cap_changed', broadcastId,
      { broadcast_id: broadcastId, ...(hasCap ? { cap_minor: capMinor } : {}), allow_unpriced: change.allowUnpriced === true });
  }, getWorkerPrisma());
}

/**
 * Whether resuming a campaign that a cap paused would only pause it again, and why. The caps must leave room for the
 * person who is really next, in the order of planBroadcastResume (whatsapp/broadcast-resume.ts), leaving out those it
 * skips: with room only for a cheaper person further down, Resume would pause at once and alert every admin again. With
 * nobody pending, a "Retry failed" pass was paused: then its failed people count instead. Takes no lock; the claim
 * decides for real.
 */
export async function costCapStillReached(scope: TenantContext, broadcastId: string): Promise<CostCapHit | null> {
  return withTenant(scope, async (tx) => {
    const [row] = await tx.$queryRaw<{ cap: string | null; allowed: boolean; spent: string }[]>`
      SELECT b.cost_cap_minor::text AS cap, b.cost_unpriced_allowed AS allowed,
        (SELECT coalesce(sum(s.claimed_minor),0)::text FROM campaign_cost_spend s WHERE s.account_id=b.account_id AND s.broadcast_id=b.id) AS spent
      FROM broadcasts b WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid`;
    if (!row) return null;
    const month = await readWorkspaceCost(tx, scope.accountId);
    if (row.cap === null && month.monthly_cap_minor === null) return null;
    const [next] = await tx.$queryRaw<{ claimed: boolean; prefix: string; category: string | null }[]>(Prisma.sql`
      WITH own AS (SELECT ${CAMPAIGN_CATEGORY} AS category FROM broadcasts b WHERE b.account_id=${scope.accountId}::uuid AND b.id=${broadcastId}::uuid),
      versions AS (SELECT b.id, ${CAMPAIGN_CATEGORY} AS category FROM broadcast_variants b WHERE b.account_id=${scope.accountId}::uuid AND b.broadcast_id=${broadcastId}::uuid)
      SELECT r.cost_claimed_minor IS NOT NULL AS claimed, CASE WHEN c.phone_normalized ~ '^[0-9]{8,15}$' THEN left(c.phone_normalized,4) ELSE '' END AS prefix,
        coalesce(v.category, own.category) AS category
      FROM broadcast_recipients r CROSS JOIN own
      JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
      LEFT JOIN versions v ON v.id=r.variant_id
      WHERE r.account_id=${scope.accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.outcome_uncertain_at IS NULL
        AND (r.error_code IS NULL OR r.error_code NOT IN (${Prisma.join([...FINAL_RECIPIENT_CODES])}))
        AND c.blocked_at IS NULL AND c.opted_out_at IS NULL AND (c.phone_normalized ~ '^[1-9][0-9]{7,14}$' OR c.wa_user_id IS NOT NULL)
        AND (r.status='pending' OR (r.status='failed' AND NOT EXISTS (SELECT 1 FROM broadcast_recipients p
          WHERE p.account_id=r.account_id AND p.broadcast_id=r.broadcast_id AND p.status='pending')))
      ORDER BY r.created_at, r.id LIMIT 1`);
    if (!next || next.claimed) return null;
    const cards = await listRateCards({ currency: COST_CAP_CURRENCY }, tx);
    const units = priceUnits(cards, next.category, next.prefix.padEnd(8, '0'));
    if (units === null) return row.allowed ? null : 'unpriced';
    const over = (spentMinor: number | string, capMinor: number | string | null) => capMinor !== null && toUnits(spentMinor) + units > toUnits(capMinor);
    if (over(row.spent, row.cap)) return 'campaign';
    return over(month.month_spent_minor, month.monthly_cap_minor) ? 'month' : null;
  });
}
