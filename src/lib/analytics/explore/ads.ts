// Ads figures for the custom charts, from the stored Meta insights and Bodhinox's own records. No Meta call.
//
// Spend, impressions, clicks and leads are Meta's, stored once per level: a question reads one level only (ads when
// grouped by ad, campaigns otherwise), so nothing counts twice. Chats and revenue are Bodhinox's, defined as on the Ads
// pages: chats are conversations with an ad click, revenue is net paid money from people whose latest ad click was within
// REVENUE_WINDOW_DAYS before paying. Revenue is dated by the payment, not by the click or the day of the spend.
//
// Meta reports whole days, so a one-day question ('clock') answers with one row, keyed by the day's first hour, for every figure.

import { Prisma } from '@prisma/client';
import { currencyExponent, isCurrencyCode, minorFromDb } from '@/lib/commerce/money';
import { countsAsRevenueSql } from '@/lib/commerce/revenue-cohort';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { REVENUE_WINDOW_DAYS } from '@/lib/meta-ads/insights';
import { MAX_ROWS, type MeasureId } from './catalogue';
import { fromSql, localKey, toSql, whereSql, type ExploreSource, type SourceQuery, type SourceRow } from './source';

type AdsMeasure = Extract<MeasureId, `ads.${string}`>;

/**
 * attributedPaymentsSql (lib/meta-ads/insights.ts) with the time of each payment added as the last column.
 * A test keeps the two equal.
 */
export function attributedPaymentsAtSql(accountId: string, start: Prisma.Sql, end: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT r.source_id, pay.currency, pay.minor, pay.at FROM (
      SELECT o.contact_id, o.paid_at AS at, o.currency,
        greatest(coalesce(o.amount_paid_minor, o.total_minor, 0) - coalesce(o.amount_refunded_minor, 0), 0) AS minor
      FROM orders o
      WHERE o.account_id=${accountId}::uuid AND o.paid_at >= ${start} AND o.paid_at < ${end} AND o.contact_id IS NOT NULL
        AND ${countsAsRevenueSql}
      UNION ALL
      SELECT p.contact_id, p.paid_at, p.currency, p.amount_minor
      FROM payment_links p
      WHERE p.account_id=${accountId}::uuid AND p.status='paid' AND p.order_id IS NULL
        AND p.paid_at >= ${start} AND p.paid_at < ${end} AND p.contact_id IS NOT NULL
    ) pay
    JOIN LATERAL (
      SELECT x.source_id FROM ad_referrals x
      WHERE x.account_id=${accountId}::uuid AND x.contact_id = pay.contact_id AND x.source_type='ad' AND x.source_id IS NOT NULL
        AND x.created_at <= pay.at AND x.created_at > pay.at - make_interval(days => ${REVENUE_WINDOW_DAYS})
      ORDER BY x.created_at DESC LIMIT 1
    ) r ON true`;
}

/** The key of a local time, or of an ad id (`none` when the ad or its campaign is not known here). */
function keyOf(q: SourceQuery, local: Prisma.Sql, adId: Prisma.Sql, group = q.group): Prisma.Sql {
  const ad = (column: Prisma.Sql) => Prisma.sql`coalesce(
    (SELECT k.${column} FROM meta_ad_objects k WHERE k.account_id=${q.accountId}::uuid AND k.level='ad' AND k.object_id=${adId}),
    (SELECT k.${column} FROM meta_ad_insights k WHERE k.account_id=${q.accountId}::uuid AND k.level='ad' AND k.object_id=${adId}
      AND k.${column} IS NOT NULL ORDER BY k.day DESC LIMIT 1), 'none')`;
  switch (group) {
    case 'adCampaign': return ad(Prisma.sql`campaign_id`);
    case 'ad': return ad(Prisma.sql`object_id`);
    case 'clock': return localKey('clock', Prisma.sql`date_trunc('day', ${local})`)!;
    case 'day': case 'week': case 'month': case 'weekday': return localKey(group, local)!;
    default: throw new Error(`Ads cannot be grouped by ${group}`);
  }
}

const levelOf = (q: SourceQuery) => (q.group === 'ad' || q.where.some((f) => f.group === 'ad') ? 'ad' : 'campaign');

interface MoneyRow { currency: string | null; kind: 'spend' | 'revenue'; amount: number; store: boolean }

/** The one currency reported. Spend decides where it is asked for, because revenue beside it counts only in its currency. */
async function pickCurrency(q: SourceQuery, spend: boolean, revenue: boolean): Promise<{ currency: string | null; otherCurrencies: boolean }> {
  const found = await q.tx.$queryRaw<MoneyRow[]>(Prisma.sql`
    SELECT m.currency, m.kind, m.amount::float8 AS amount,
      coalesce(m.currency = (SELECT s.currency FROM commerce_settings s WHERE s.account_id=${q.accountId}::uuid), false) AS store
    FROM (
      SELECT i.currency, 'spend' AS kind, sum(i.spend) AS amount FROM meta_ad_insights i
      WHERE i.account_id=${q.accountId}::uuid AND i.level=${levelOf(q)} AND i.day BETWEEN ${q.range.startDay}::date AND ${q.range.endDay}::date
      GROUP BY i.currency
      ${revenue ? Prisma.sql`UNION ALL SELECT a.currency, 'revenue', sum(a.minor)
        FROM (${attributedPaymentsAtSql(q.accountId, fromSql(q.range), toSql(q.range))}) a GROUP BY a.currency` : Prisma.empty}
    ) m ORDER BY m.amount DESC, m.currency`);
  const known = found.filter((r) => isCurrencyCode(r.currency));
  const some = (kind: MoneyRow['kind']) => known.filter((r) => r.kind === kind && r.amount > 0);
  const choices = [...(spend ? [some('spend'), some('revenue')] : [some('revenue'), some('spend')]), known].find((list) => list.length) ?? [];
  const currency = (choices.find((r) => r.store) ?? choices[0])?.currency ?? null;
  return {
    currency,
    otherCurrencies: found.some((r) => (r.kind === 'spend' ? spend : revenue) && r.amount > 0 && r.currency !== currency),
  };
}

interface Row {
  key: string | null; total: boolean; name: string | null; spend: bigint | null; revenue: bigint | null; other: boolean | null;
  impressions: bigint | null; clicks: bigint | null; leads: bigint | null; paid_leads: bigint | null; chats: bigint;
}

/** What the rows are ordered by: the first figure asked for. */
const RANK: Record<AdsMeasure, Prisma.Sql> = {
  'ads.spend': Prisma.sql`g.spend`,
  'ads.revenue': Prisma.sql`g.revenue`,
  'ads.return': Prisma.sql`g.revenue / nullif(g.spend, 0)`,
  'ads.impressions': Prisma.sql`g.impressions`,
  'ads.clicks': Prisma.sql`g.clicks`,
  'ads.leads': Prisma.sql`g.leads`,
  'ads.chats': Prisma.sql`g.chats`,
  'ads.costPerLead': Prisma.sql`g.spend / nullif(g.paid_leads, 0)`,
};

export const adsSource: ExploreSource = {
  available: () => metaAdsConfig() !== null,

  async run(q) {
    const measures = q.measures as AdsMeasure[];
    const asks = (...ids: AdsMeasure[]) => ids.some((id) => measures.includes(id));
    if (q.split) throw new Error('Ads cannot be split');
    if (!measures.length || !measures.every((m) => Object.hasOwn(RANK, m))) throw new Error('Not an ads figure');
    const spend = asks('ads.spend', 'ads.return', 'ads.costPerLead');
    const revenue = asks('ads.revenue', 'ads.return');
    const { currency, otherCurrencies } = spend || revenue
      ? await pickCurrency(q, spend, revenue) : { currency: null, otherCurrencies: false };

    const { accountId, range } = q;
    const level = levelOf(q);
    const named = q.group === 'adCampaign' || q.group === 'ad';
    const parts: Prisma.Sql[] = [];
    if (spend || asks('ads.impressions', 'ads.clicks', 'ads.leads')) parts.push(Prisma.sql`
      SELECT ${named ? Prisma.sql`i.object_id` : keyOf(q, Prisma.sql`i.day::timestamp`, Prisma.sql`i.object_id`)} AS key,
        CASE WHEN i.currency=${currency}::text THEN i.spend END AS spend, NULL::numeric AS revenue,
        i.currency IS DISTINCT FROM ${currency}::text AS other, i.impressions, i.clicks, i.leads,
        CASE WHEN i.currency=${currency}::text THEN i.leads END AS paid_leads, NULL::text AS chat
      FROM meta_ad_insights i
      WHERE i.account_id=${accountId}::uuid AND i.level=${level} AND i.day BETWEEN ${range.startDay}::date AND ${range.endDay}::date
        ${whereSql(q.where, (g) => (g === 'ad' || g === 'adCampaign' ? Prisma.sql`i.object_id` : keyOf(q, Prisma.sql`i.day::timestamp`, Prisma.sql`i.object_id`, g)))}`);
    if (revenue) parts.push(Prisma.sql`
      SELECT ${keyOf(q, Prisma.sql`(a.at AT TIME ZONE ${range.timezone})`, Prisma.sql`a.source_id`)} AS key,
        NULL::numeric AS spend, CASE WHEN a.currency=${currency}::text THEN a.minor END::numeric AS revenue,
        a.currency IS DISTINCT FROM ${currency}::text AS other, NULL::bigint AS impressions, NULL::bigint AS clicks, NULL::bigint AS leads,
        NULL::bigint AS paid_leads, NULL::text AS chat
      FROM (${attributedPaymentsAtSql(accountId, fromSql(range), toSql(range))}) a
      WHERE true${whereSql(q.where, (g) => keyOf(q, Prisma.sql`(a.at AT TIME ZONE ${range.timezone})`, Prisma.sql`a.source_id`, g))}`);
    if (asks('ads.chats')) parts.push(Prisma.sql`
      SELECT ${keyOf(q, Prisma.sql`(r.created_at AT TIME ZONE ${range.timezone})`, Prisma.sql`r.source_id`)} AS key,
        NULL::numeric AS spend, NULL::numeric AS revenue, false AS other, NULL::bigint AS impressions, NULL::bigint AS clicks,
        NULL::bigint AS leads, NULL::bigint AS paid_leads, coalesce(r.conversation_id::text, r.id::text) AS chat
      FROM ad_referrals r
      WHERE r.account_id=${accountId}::uuid AND r.source_type='ad' AND r.created_at >= ${fromSql(range)} AND r.created_at < ${toSql(range)}
        ${whereSql(q.where, (g) => keyOf(q, Prisma.sql`(r.created_at AT TIME ZONE ${range.timezone})`, Prisma.sql`r.source_id`, g))}`);

    // The row without a key is the whole period; it sorts first, so the limit never drops it.
    const found = await q.tx.$queryRaw<Row[]>(Prisma.sql`
      WITH facts AS (${Prisma.join(parts, ' UNION ALL ')}), g AS (
        SELECT key, GROUPING(key)=1 AS total, sum(spend) * ${10 ** currencyExponent(currency ?? 'USD')}::int AS spend, sum(revenue) AS revenue,
          bool_or(other) AS other, sum(impressions) AS impressions, sum(clicks) AS clicks, sum(leads) AS leads,
          sum(paid_leads) AS paid_leads, count(DISTINCT chat) AS chats
        FROM facts GROUP BY GROUPING SETS ((key), ())
      )
      SELECT g.key, g.total, round(g.spend)::bigint AS spend, g.revenue::bigint AS revenue, g.other, g.impressions::bigint AS impressions,
        g.clicks::bigint AS clicks, g.leads::bigint AS leads, g.paid_leads::bigint AS paid_leads, g.chats,
        ${named ? Prisma.sql`coalesce(
          (SELECT n.name FROM meta_ad_insights n WHERE n.account_id=${accountId}::uuid AND n.level=${level} AND n.object_id=g.key
            ORDER BY n.day DESC LIMIT 1),
          (SELECT n.name FROM meta_ad_objects n WHERE n.account_id=${accountId}::uuid AND n.level=${level} AND n.object_id=g.key))`
          : Prisma.sql`NULL::text`} AS name
      FROM g ORDER BY g.total DESC, ${RANK[measures[0]]} DESC NULLS LAST, g.key
      ${named ? Prisma.sql`LIMIT ${MAX_ROWS + 2}` : Prisma.empty}`);

    const valuesOf = (r: Row | undefined): SourceRow['values'] => {
      // A campaign or ad whose money is all in another currency has no amount here; everything else without rows has zero.
      const nothing = named && r && !r.total && r.other ? null : 0;
      const spent = minorFromDb(r?.spend) ?? nothing;
      const earned = minorFromDb(r?.revenue) ?? nothing;
      const paidLeads = Number(r?.paid_leads ?? 0);
      const all: Record<AdsMeasure, number | null> = {
        'ads.spend': spent,
        'ads.revenue': earned,
        'ads.return': spent && earned !== null ? Math.round((earned / spent) * 100) / 100 : null,
        'ads.impressions': Number(r?.impressions ?? 0),
        'ads.clicks': Number(r?.clicks ?? 0),
        'ads.leads': Number(r?.leads ?? 0),
        'ads.chats': Number(r?.chats ?? 0),
        'ads.costPerLead': spent !== null && paidLeads > 0 ? Math.round(spent / paidLeads) : null,
      };
      return Object.fromEntries(measures.map((m) => [m, all[m]]));
    };
    return {
      rows: found.filter((r) => !r.total)
        .map((r) => ({ key: r.key ?? 'none', ...(r.name ? { name: r.name } : {}), values: valuesOf(r) }))
        .filter((r) => Object.values(r.values).some((v) => v !== null)),
      totals: valuesOf(found.find((r) => r.total)),
      currency,
      otherCurrencies,
    };
  },
};
