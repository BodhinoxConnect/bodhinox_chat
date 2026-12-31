/**
 * Automatic best-customer groups (v1.4-i), behind RFM_SEGMENTS_ENABLED: every buyer is scored 1 to 5 on recency,
 * frequency and spend, and the scores give one group (RFM_BASE_GROUPS) and the big_spender mark.
 *
 * The worker queues one commerce.rfm_refresh job per workspace and local day from 03:00 workspace time. It works out the
 * cut points, keeps them in commerce_rfm_state and replaces contact_purchase_stats. From then on the trigger on orders
 * queues commerce.rfm_refresh_contact when a paid order changes: the same scoring for one buyer with the kept cut points.
 * Both can be repeated safely and send nothing.
 *
 * The counted orders must stay the same as countedOrders in src/lib/audience/filter.ts and shopStatsTx in
 * src/lib/contacts/commerce-summary.ts, so a buyer's group agrees with the shop figures shown beside it. Only the
 * workspace's most used order currency is scored; amounts in different currencies are never added up.
 * Nothing here logs a contact, an order or an amount.
 */
import { Prisma } from '@prisma/client';
import { localDay, workspaceZoneOf } from '@/lib/analytics/range';
import { localParts } from '@/lib/appointments/time';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import {
  RFM_BATCH, RFM_FIXED_FREQUENCY, RFM_FIXED_RECENCY, RFM_MAX_BATCHES, RFM_MIN_BUYERS_FOR_QUINTILES, RFM_REFRESH_HOUR,
  rfmSegmentsEnabled,
} from './rfm-config';
import { RFM_GROUPS, type RfmGroup } from './rfm-groups';

export const RFM_REFRESH_JOB = 'commerce.rfm_refresh';
const SCHEDULE_CHECK_MS = 10 * 60_000;
const TIMEOUT = { timeoutMs: 120_000 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Four rising cut points per score. Money is minor units as text, never a JS number. */
export interface RfmCuts { recency: number[]; frequency: number[]; monetary: string[] }
export type RfmMode = 'quintiles' | 'fixed';

/**
 * The cut points: the workspace's own fifths from 50 buyers, fixed ones (spend from the median) below that. Pure.
 * A frequency fifth is never below its fixed cut: where most buyers ordered once every fifth is 1, and a second order
 * would otherwise score 5 ("bought very often").
 */
export function rfmCuts(buyers: number, quantiles: RfmCuts, medianNet: string): { mode: RfmMode; cuts: RfmCuts } {
  if (buyers >= RFM_MIN_BUYERS_FOR_QUINTILES) {
    return { mode: 'quintiles', cuts: { ...quantiles, frequency: quantiles.frequency.map((cut, i) => Math.max(cut, RFM_FIXED_FREQUENCY[i])) } };
  }
  const median = BigInt(medianNet);
  return {
    mode: 'fixed',
    cuts: {
      recency: [...RFM_FIXED_RECENCY],
      frequency: [...RFM_FIXED_FREQUENCY],
      monetary: [median / BigInt(2), median, median * BigInt(2), median * BigInt(4)].map(String),
    },
  };
}

const COUNTED = Prisma.sql`o.contact_id IS NOT NULL AND o.paid_at IS NOT NULL AND o.status NOT IN ('cancelled','expired')`;

/** One row per buyer in `currency`: orders, net and the first and last order. */
const buyersSql = (accountId: string, currency: string, now: Date, scope: Prisma.Sql) => Prisma.sql`
  SELECT b.*, GREATEST(floor(extract(epoch FROM ${now}::timestamptz - b.last_at) / 86400), 0)::int AS days FROM (
    SELECT o.contact_id, count(*)::int AS orders,
      sum(GREATEST(COALESCE(o.total_minor, o.subtotal_minor) - o.amount_refunded_minor, 0))::bigint AS net,
      min(o.created_at) AS first_at, max(o.created_at) AS last_at
    FROM orders o JOIN contacts c ON c.account_id=o.account_id AND c.id=o.contact_id
    WHERE o.account_id=${accountId}::uuid AND o.currency=${currency} AND ${COUNTED} ${scope}
    GROUP BY o.contact_id) b`;

/** Scores the buyers in `scope` and stores them. The only place the group rules live. */
function upsertStatsSql(accountId: string, currency: string, cuts: RfmCuts, now: Date, scope: Prisma.Sql): Prisma.Sql {
  const above = (value: Prisma.Sql, list: (number | string)[]) =>
    Prisma.sql`(SELECT count(*)::int FROM unnest(${list.map(String)}::text[]) q WHERE ${value} > q::bigint)`;
  return Prisma.sql`
    WITH scored AS (
      SELECT b.*, 5 - ${above(Prisma.sql`b.days`, cuts.recency)} AS r, 1 + ${above(Prisma.sql`b.orders`, cuts.frequency)} AS f,
        1 + ${above(Prisma.sql`b.net`, cuts.monetary)} AS m
      FROM (${buyersSql(accountId, currency, now, scope)}) b)
    INSERT INTO contact_purchase_stats(account_id,contact_id,currency,orders_count,net_minor,first_order_at,last_order_at,
      recency_score,frequency_score,monetary_score,segment,big_spender,computed_at)
    SELECT ${accountId}::uuid, s.contact_id, ${currency}, s.orders, s.net, s.first_at, s.last_at, s.r, s.f, s.m,
      CASE WHEN s.r >= 4 AND s.f >= 4 THEN 'champions'
        WHEN s.r >= 3 AND s.f >= 3 THEN 'loyal'
        WHEN s.r >= 4 AND s.orders = 1 THEN 'new'
        WHEN s.r >= 3 THEN 'promising'
        WHEN s.f >= 4 THEN 'cant_lose'
        WHEN s.f >= 2 THEN 'at_risk'
        ELSE 'lost' END,
      s.m = 5, now()
    FROM scored s ORDER BY s.contact_id
    ON CONFLICT (account_id, contact_id) DO UPDATE SET currency=EXCLUDED.currency, orders_count=EXCLUDED.orders_count,
      net_minor=EXCLUDED.net_minor, first_order_at=EXCLUDED.first_order_at, last_order_at=EXCLUDED.last_order_at,
      recency_score=EXCLUDED.recency_score, frequency_score=EXCLUDED.frequency_score, monetary_score=EXCLUDED.monetary_score,
      segment=EXCLUDED.segment, big_spender=EXCLUDED.big_spender, computed_at=EXCLUDED.computed_at`;
}

let lastScheduleCheck = 0;
export function resetRfmScheduleForTests(): void {
  lastScheduleCheck = 0;
}

/** Queues one job per workspace with a buyer and local day, from 03:00 there. Returns 0 without a query while the switch is off. */
export async function scheduleRfmRefresh(now: number = Date.now(), force = false): Promise<number> {
  if (!rfmSegmentsEnabled()) return 0;
  if (!force && now - lastScheduleCheck < SCHEDULE_CHECK_MS) return 0;
  const rows = await getWorkerPrisma().$queryRaw<{ account_id: string; timezone: string | null }[]>`
    SELECT account_id::text AS account_id, timezone FROM crm_rfm_refresh_accounts()`;
  const at = new Date(now);
  const entries = rows.flatMap((row) => {
    const zone = workspaceZoneOf(row.timezone);
    return Number(localParts(at, zone).hhmm.slice(0, 2)) < RFM_REFRESH_HOUR ? []
      : [{ tenantId: row.account_id, dedupeKey: `rfm:${row.account_id}:${localDay(at, zone)}` }];
  });
  const queued = await enqueueTenantJobs(RFM_REFRESH_JOB, {}, entries, 2);
  lastScheduleCheck = now;
  return queued;
}

/** The nightly job: new cut points, every buyer scored again, and the rows of people who no longer count removed. */
export async function runRfmRefresh(accountId: string, now: Date = new Date()): Promise<void> {
  if (!rfmSegmentsEnabled()) return;
  const worker = { accountId, role: 'owner' as const };
  const run = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant(worker, work, getWorkerPrisma(), TIMEOUT);

  const plan = await run(async (tx) => {
    const [main] = await tx.$queryRaw<{ currency: string; started: string }[]>(Prisma.sql`
      SELECT o.currency, now()::text AS started FROM orders o JOIN contacts c ON c.account_id=o.account_id AND c.id=o.contact_id
      WHERE o.account_id=${accountId}::uuid AND ${COUNTED}
      GROUP BY o.currency ORDER BY count(*) DESC, o.currency LIMIT 1`);
    if (!main) {
      await tx.$executeRaw`DELETE FROM commerce_rfm_state WHERE account_id=${accountId}::uuid`;
      await tx.$executeRaw`DELETE FROM contact_purchase_stats WHERE account_id=${accountId}::uuid`;
      return null;
    }
    const fifths = Prisma.sql`ARRAY[0.2,0.4,0.6,0.8]::float8[]`;
    const [q] = await tx.$queryRaw<{ buyers: number; recency: number[]; frequency: number[]; monetary: string[]; median: string }[]>(Prisma.sql`
      SELECT count(*)::int AS buyers, percentile_disc(${fifths}) WITHIN GROUP (ORDER BY b.days) AS recency,
        percentile_disc(${fifths}) WITHIN GROUP (ORDER BY b.orders) AS frequency,
        (percentile_disc(${fifths}) WITHIN GROUP (ORDER BY b.net))::text[] AS monetary,
        (percentile_disc(0.5) WITHIN GROUP (ORDER BY b.net))::text AS median
      FROM (${buyersSql(accountId, main.currency, now, Prisma.empty)}) b`);
    const { mode, cuts } = rfmCuts(q.buyers, { recency: q.recency, frequency: q.frequency, monetary: q.monetary }, q.median);
    // A first run has no row to update: it is added once every buyer is scored, because the row is what says the groups
    // can be used (shop_rfm in filter.ts).
    await tx.$executeRaw`UPDATE commerce_rfm_state SET currency=${main.currency}, buyers=${q.buyers}, mode=${mode},
      cuts=${JSON.stringify(cuts)}::jsonb, refreshed_at=now() WHERE account_id=${accountId}::uuid`;
    return { ...main, cuts, mode, buyers: q.buyers };
  });
  if (!plan) return;

  let cursor = '00000000-0000-0000-0000-000000000000';
  for (let batch = 0; batch < RFM_MAX_BATCHES; batch++) {
    const page = await run(async (tx) => {
      const ids = (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT DISTINCT o.contact_id, o.contact_id::text AS id FROM orders o
        WHERE o.account_id=${accountId}::uuid AND o.currency=${plan.currency} AND ${COUNTED} AND o.contact_id > ${cursor}::uuid
        ORDER BY o.contact_id LIMIT ${RFM_BATCH}`)).map((row) => row.id);
      if (ids.length) await tx.$executeRaw(upsertStatsSql(accountId, plan.currency, plan.cuts, now, Prisma.sql`AND o.contact_id = ANY(${ids}::uuid[])`));
      return ids;
    });
    if (page.length < RFM_BATCH) {
      // Every buyer was scored again, so an older row belongs to someone whose orders no longer count.
      await run(async (tx) => {
        await tx.$executeRaw`DELETE FROM contact_purchase_stats
          WHERE account_id=${accountId}::uuid AND computed_at < ${plan.started}::timestamptz`;
        await tx.$executeRaw`
          INSERT INTO commerce_rfm_state(account_id,currency,buyers,mode,cuts,refreshed_at)
          VALUES(${accountId}::uuid,${plan.currency},${plan.buyers},${plan.mode},${JSON.stringify(plan.cuts)}::jsonb,now())
          ON CONFLICT (account_id) DO NOTHING`;
      });
      return;
    }
    cursor = page[page.length - 1];
  }
  console.error('[rfm] batch limit reached; not every buyer was scored', { batches: RFM_MAX_BATCHES });
}

/** The job the trigger on orders queues: one buyer, with the cut points of the last nightly run. */
export async function runRfmContactRefresh(accountId: string, payload: Record<string, unknown>, now: Date = new Date()): Promise<void> {
  const contactId = payload.contactId;
  if (!rfmSegmentsEnabled() || typeof contactId !== 'string' || !UUID.test(contactId)) return;
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [state] = await tx.$queryRaw<{ currency: string; cuts: RfmCuts }[]>`
      SELECT currency, cuts FROM commerce_rfm_state WHERE account_id=${accountId}::uuid`;
    if (!state) return;
    const stored = await tx.$executeRaw(upsertStatsSql(accountId, state.currency, state.cuts, now, Prisma.sql`AND o.contact_id = ${contactId}::uuid`));
    if (!stored) await tx.$executeRaw`DELETE FROM contact_purchase_stats WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid`;
  }, getWorkerPrisma());
}

/** Whether the groups of this workspace have been calculated. */
export async function rfmReady(tx: TenantTransaction, accountId: string): Promise<boolean> {
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM commerce_rfm_state WHERE account_id=${accountId}::uuid`).length > 0;
}

export interface RfmOverview {
  /** Null before the first nightly run. */
  refreshed_at: string | null;
  currency?: string;
  mode?: RfmMode;
  buyers?: number;
  /** Every group, zeros included; empty before the first run. Archived contacts are left out, as in segments. sendable: not opted out and not blocked. */
  groups: { key: RfmGroup; total: number; sendable: number }[];
}

/** The read-only cards on Contacts > Segments. Agents and above: RLS gives a viewer no rows. */
export async function rfmOverview(tx: TenantTransaction, accountId: string): Promise<RfmOverview> {
  const [state] = await tx.$queryRaw<{ currency: string; mode: RfmMode; buyers: number; refreshed_at: Date }[]>`
    SELECT currency, mode, buyers, refreshed_at FROM commerce_rfm_state WHERE account_id=${accountId}::uuid`;
  if (!state) return { refreshed_at: null, groups: [] };
  const rows = await tx.$queryRaw<{ segment: string; big: boolean; total: number; sendable: number }[]>`
    SELECT s.segment, s.big_spender AS big, count(*)::int AS total,
      count(*) FILTER (WHERE c.opted_out_at IS NULL AND c.blocked_at IS NULL)::int AS sendable
    FROM contact_purchase_stats s JOIN contacts c ON c.account_id=s.account_id AND c.id=s.contact_id
    WHERE s.account_id=${accountId}::uuid AND c.archived_at IS NULL GROUP BY s.segment, s.big_spender`;
  const groups = RFM_GROUPS.map((key) => {
    const own = rows.filter((row) => (key === 'big_spenders' ? row.big : row.segment === key));
    return { key, total: own.reduce((n, row) => n + row.total, 0), sendable: own.reduce((n, row) => n + row.sendable, 0) };
  });
  return { refreshed_at: new Date(state.refreshed_at).toISOString(), currency: state.currency, mode: state.mode, buyers: state.buyers, groups };
}
