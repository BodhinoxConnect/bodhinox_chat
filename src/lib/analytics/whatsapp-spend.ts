// WhatsApp spend (Analytics > Spend, backlog 321, behind WHATSAPP_SPEND_REPORT_ENABLED; owners and admins, and the Billing area).
//
// Everything about WhatsApp here is Meta's own approximate figure, never an invoice. Days are Meta's days (they begin at midnight of the
// WhatsApp account), and only days the spend sync has read count (whatsapp_cost_reads, src/lib/whatsapp/spend-sync.ts).
//   - by month, country and category: whatsapp_message_costs, the same rows the Campaigns page adds up;
//   - by number: whatsapp_number_costs. It holds the same messages a second time, so it is only ever shown as a split of the first
//     total: what the numbers do not explain is the line without a number, and the lines add up to the total;
//   - an amount Meta left out is counted as "messages without an amount", never as zero;
//   - amounts of different currencies are separate lines;
//   - the estimate before sending (campaign_cost_spend, Meta's list prices, India months) stands beside it and is never added to it.
// Counts, amounts and the workspace's own number names only.

import { Prisma } from '@prisma/client';

import { quartersToCredits } from '@/lib/ai/credits';
import { can } from '@/lib/auth/permissions';
import type { AccountRole } from '@/lib/auth/roles';
import { listAddons } from '@/lib/billing/addons';
import type { TenantTransaction } from '@/lib/db/tenant';
import { figureGaps, type FigureGaps } from './known-days';
import { META_BILLING_URL } from './message-costs';
import { AnalyticsInputError } from './queries';
import { AnalyticsRangeError, type AnalyticsRange } from './range';
import { lastSettledDay } from './spend-config';

/** The most lines one download holds. */
export const SPEND_DETAIL_LIMIT = 50_000;

export interface SpendFigures {
  currency: string | null;
  /** Messages Meta charges for. */
  billable: number;
  free: number;
  /** Meta's approximate amount in the currency's major unit; null when Meta sent none. */
  cost: number | null;
  /** Charged messages Meta sent no amount for: they are missing in `cost`. */
  unpriced: number;
}

export interface SpendReport {
  totals: SpendFigures[];
  /** YYYY-MM of Meta's days. `incomplete`: a day of it was cut off. */
  months: (SpendFigures & { month: string; incomplete: boolean })[];
  countries: (SpendFigures & { country: string })[];
  categories: (SpendFigures & { category: string })[];
  /** Adds up to `totals`. `id` null: without a number. */
  numbers: (SpendFigures & { id: string | null; label: string | null })[];
  /** Days of the range that are over and whose figures are not whole. */
  incompleteDays: string[];
  /** The same for the split by number. */
  numbersIncompleteDays: string[];
  /** Days of the range without figures; empty when there is nothing to say. */
  gaps?: FigureGaps;
  /** Days not read by number yet. */
  numbersUnreadDays: number;
  /** On some days only this workspace's own numbers are counted. */
  ownNumbersOnly: boolean;
  /** Meta charged messages in the range and sent no amount at all. */
  noAmounts: boolean;
  lastReadAt: string | null;
  /** What campaigns were expected to cost at list price, per India month the range touches. Empty while cost limits are not used. */
  estimate: { month: string; amountMinor: number | null; currency: 'INR'; messages: number; unpriced: number }[];
  /** AI credits of Bodhinox; null for an admin the workspace keeps out of billing. */
  aiCredits: {
    months: { month: string; credits: number }[];
    packs: { id: string; credits: number; left: number | null; boughtAt: string; endsAt: string | null }[];
  } | null;
  billingUrl: string;
}

const money = (n: number | null) => (n === null ? null : Math.round(Number(n) * 1e6) / 1e6);
const acc = (accountId: string) => Prisma.sql`${accountId}::uuid`;
const inRange = (alias: string, range: AnalyticsRange) =>
  Prisma.sql`${Prisma.raw(alias)}.day BETWEEN ${range.startDay}::date AND ${range.endDay}::date`;

/** Meta's figures by country, of days that were read and are certain. */
const countryRows = (accountId: string, range: AnalyticsRange) => Prisma.sql`
  SELECT c.waba_id, c.day, c.category, c.pricing_type, c.country, c.currency, c.volume, c.cost, r.complete
  FROM whatsapp_cost_reads r JOIN whatsapp_message_costs c ON c.account_id=r.account_id AND c.waba_id=r.waba_id AND c.day=r.day
  WHERE r.account_id=${acc(accountId)} AND ${inRange('r', range)} AND r.known`;

/**
 * The same messages by number, plus a row without a number for what is left of each day, category and type. Amounts are stored to the
 * millionth per row, so a difference below a thousandth without a message is rounding.
 *
 * When Meta corrected a day between the two questions, its numbers can add up to more than its total. The split of such a day is not used
 * and marked incomplete (`misfit`): the whole day is then in the line without a number, never less than nothing.
 */
const splitDays = (accountId: string, range: AnalyticsRange) => Prisma.sql`
  split AS (
    SELECT n.waba_id, n.day, n.whatsapp_config_id, n.category, n.pricing_type, n.currency, n.volume, n.cost,
      CASE WHEN n.cost IS NULL THEN n.volume ELSE 0 END AS unknown, r.numbers_complete AS complete
    FROM whatsapp_cost_reads r JOIN whatsapp_number_costs n ON n.account_id=r.account_id AND n.waba_id=r.waba_id AND n.day=r.day
    WHERE r.account_id=${acc(accountId)} AND ${inRange('r', range)} AND r.known AND r.numbers_complete IS NOT NULL
  ), total AS (
    SELECT waba_id, day, category, pricing_type, COALESCE(currency,'') AS cur, sum(volume) AS volume, sum(cost) AS cost,
      sum(CASE WHEN cost IS NULL THEN volume ELSE 0 END) AS unknown, bool_and(complete) AS complete
    FROM (${countryRows(accountId, range)}) c GROUP BY 1, 2, 3, 4, 5
  ), misfit AS (
    SELECT DISTINCT p.waba_id, p.day FROM (SELECT waba_id, day, category, pricing_type, COALESCE(currency,'') AS cur, sum(volume) AS volume, sum(cost) AS cost, sum(unknown) AS unknown
      FROM split GROUP BY 1, 2, 3, 4, 5) p LEFT JOIN total t USING (waba_id, day, category, pricing_type, cur)
    WHERE p.volume > COALESCE(t.volume,0) OR COALESCE(p.cost,0) >= COALESCE(t.cost,0) + 0.001 OR p.unknown > COALESCE(t.unknown,0)
  )`;

const numberRows = (accountId: string, range: AnalyticsRange) => Prisma.sql`
  WITH ${splitDays(accountId, range)}, named AS (
    SELECT * FROM split s WHERE NOT EXISTS (SELECT 1 FROM misfit m WHERE m.waba_id=s.waba_id AND m.day=s.day)
  ), placed AS (
    SELECT waba_id, day, category, pricing_type, COALESCE(currency,'') AS cur, sum(volume) AS volume, sum(cost) AS cost, sum(unknown) AS unknown,
      bool_and(complete) AS complete
    FROM named GROUP BY 1, 2, 3, 4, 5
  )
  SELECT whatsapp_config_id::text AS number, day, category, pricing_type, currency, volume, cost, unknown, complete FROM named
  UNION ALL
  SELECT NULL, day, category, pricing_type, NULLIF(cur,''), COALESCE(t.volume,0)-COALESCE(p.volume,0),
    CASE WHEN t.cost IS NULL AND t.volume IS NOT NULL THEN NULL ELSE COALESCE(t.cost,0)-COALESCE(p.cost,0) END,
    COALESCE(t.unknown,0)-COALESCE(p.unknown,0), COALESCE(t.complete,true) AND COALESCE(p.complete,true)
      AND NOT EXISTS (SELECT 1 FROM misfit m WHERE m.waba_id=COALESCE(t.waba_id,p.waba_id) AND m.day=COALESCE(t.day,p.day))
  FROM total t FULL JOIN placed p USING (waba_id, day, category, pricing_type, cur)
  WHERE COALESCE(t.volume,0)<>COALESCE(p.volume,0) OR abs(COALESCE(t.cost,0)-COALESCE(p.cost,0)) >= 0.001`;

type Raw = { currency: string | null; billable: number; free: number; cost: number | null; unpriced: number };
const figures = (r: Raw): SpendFigures =>
  ({ currency: r.currency, billable: Number(r.billable), free: Number(r.free), cost: money(r.cost), unpriced: Number(r.unpriced) });
const mostFirst = (a: SpendFigures, b: SpendFigures) =>
  (a.currency ?? '').localeCompare(b.currency ?? '') || (b.cost ?? 0) - (a.cost ?? 0) || b.billable - a.billable || b.free - a.free;

export async function spendReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange, role: AccountRole): Promise<SpendReport> {
  const grouped = await tx.$queryRaw<(Raw & { kind: number; month: string | null; country: string | null; category: string | null; complete: boolean })[]>(Prisma.sql`
    SELECT GROUPING(month, country, category) AS kind, month, country, category, currency,
      COALESCE(sum(volume) FILTER (WHERE pricing_type='regular'),0)::float8 AS billable,
      COALESCE(sum(volume) FILTER (WHERE pricing_type<>'regular'),0)::float8 AS free, sum(cost)::float8 AS cost,
      COALESCE(sum(volume) FILTER (WHERE pricing_type='regular' AND cost IS NULL),0)::float8 AS unpriced, bool_and(complete) AS complete
    FROM (SELECT to_char(c.day,'YYYY-MM') AS month, c.* FROM (${countryRows(accountId, range)}) c) c
    GROUP BY GROUPING SETS ((currency), (month, currency), (country, currency), (category, currency))`);
  const numbers = await tx.$queryRaw<(Raw & { number: string | null; label: string | null })[]>(Prisma.sql`
    SELECT s.*, w.display_name AS label FROM (
      SELECT number, currency,
        COALESCE(sum(volume) FILTER (WHERE pricing_type='regular'),0)::float8 AS billable,
        COALESCE(sum(volume) FILTER (WHERE pricing_type<>'regular'),0)::float8 AS free, sum(cost)::float8 AS cost,
        COALESCE(sum(unknown) FILTER (WHERE pricing_type='regular'),0)::float8 AS unpriced
      FROM (${numberRows(accountId, range)}) n GROUP BY number, currency) s
    LEFT JOIN whatsapp_config w ON w.account_id=${acc(accountId)} AND w.id=s.number::uuid`);
  const settled = lastSettledDay(Date.now());
  const [reads] = await tx.$queryRaw<{ cut: string[]; numbers_cut: string[]; numbers_unread: number; own: boolean; at: Date | null }[]>(Prisma.sql`
    WITH ${splitDays(accountId, range)}, r AS (SELECT * FROM whatsapp_cost_reads r WHERE r.account_id=${acc(accountId)} AND ${inRange('r', range)} AND r.known),
    live AS (SELECT DISTINCT waba_id FROM whatsapp_config WHERE account_id=${acc(accountId)} AND status='connected' AND waba_id ~ '^[0-9]{1,32}$')
    SELECT ARRAY(SELECT DISTINCT day::text FROM r WHERE NOT complete AND day <= ${settled}::date ORDER BY 1) AS cut,
      ARRAY(SELECT day::text FROM r WHERE NOT numbers_complete AND day <= ${settled}::date UNION SELECT day::text FROM misfit ORDER BY 1) AS numbers_cut,
      (SELECT count(DISTINCT day)::int FROM r WHERE numbers_complete IS NULL) AS numbers_unread,
      EXISTS (SELECT 1 FROM r WHERE own_numbers_only) AS own,
      (SELECT min(at) FROM (SELECT max(a.read_at) AS at FROM whatsapp_cost_reads a
        WHERE a.account_id=${acc(accountId)} AND a.known AND (a.waba_id IN (SELECT waba_id FROM live) OR NOT EXISTS (SELECT 1 FROM live)) GROUP BY a.waba_id) x) AS at`);
  const estimate = await tx.$queryRaw<{ month: string; amount: number; messages: number; unpriced: number }[]>`
    SELECT to_char(month,'YYYY-MM') AS month, sum(claimed_minor)::float8 AS amount, sum(messages)::int AS messages, sum(unpriced)::int AS unpriced
    FROM campaign_cost_spend WHERE account_id=${accountId}::uuid
      AND month BETWEEN date_trunc('month', ${range.startDay}::date)::date AND ${range.endDay}::date
    GROUP BY 1 HAVING sum(messages) > 0 ORDER BY 1 DESC`;

  const of = <T extends object>(kind: number, extra: (r: (typeof grouped)[number]) => T) =>
    grouped.filter((r) => Number(r.kind) === kind).map((r) => ({ ...figures(r), ...extra(r) })).sort(mostFirst);
  // GROUPING() sets a bit for each column a row is not grouped by: month 4, country 2, category 1.
  const totals = of(7, () => ({}));
  const months = of(3, (r) => ({ month: r.month!, incomplete: !r.complete }));
  return {
    totals,
    months: months.sort((a, b) => b.month.localeCompare(a.month) || mostFirst(a, b)),
    countries: of(5, (r) => ({ country: r.country! })),
    categories: of(6, (r) => ({ category: r.category! })),
    numbers: numbers.map((r) => ({ ...figures(r), id: r.number, label: r.label }))
      .sort((a, b) => Number(a.id === null) - Number(b.id === null) || mostFirst(a, b)),
    incompleteDays: reads.cut,
    numbersIncompleteDays: reads.numbers_cut,
    gaps: await figureGaps(tx, accountId, range.startDay, range.endDay),
    numbersUnreadDays: Number(reads.numbers_unread),
    ownNumbersOnly: reads.own,
    noAmounts: totals.some((t) => t.billable > 0) && totals.every((t) => t.cost === null),
    lastReadAt: reads.at ? new Date(reads.at).toISOString() : null,
    estimate: estimate.map((r) => ({ month: r.month, currency: 'INR' as const, messages: Number(r.messages), unpriced: Number(r.unpriced),
      // Without a single price there is no estimate; that is not a cost of nothing.
      amountMinor: r.unpriced >= r.messages ? null : Number(r.amount) })),
    aiCredits: (await can(tx, { accountId, role }, 'settings.billing')) ? await aiCredits(tx, accountId, range) : null,
    billingUrl: META_BILLING_URL,
  };
}

/** AI credits used in the months the range touches, and the packs bought. Not WhatsApp: Bodhinox sells these. */
async function aiCredits(tx: TenantTransaction, accountId: string, range: AnalyticsRange): Promise<NonNullable<SpendReport['aiCredits']>> {
  const months = await tx.$queryRaw<{ month: string; quarters: number }[]>`
    SELECT period AS month, sum(value)::float8 AS quarters FROM usage_counters
    WHERE account_id=${accountId}::uuid AND metric='ai_credit_quarters'
      AND period BETWEEN ${range.startDay.slice(0, 7)} AND ${range.endDay.slice(0, 7)}
    GROUP BY period HAVING sum(value) > 0 ORDER BY period DESC`;
  const packs = (await listAddons(tx, accountId)).filter((a) => a.kind === 'ai_messages' && (a.status === 'active' || a.status === 'cancelled'));
  return {
    months: months.map((r) => ({ month: r.month, credits: quartersToCredits(Number(r.quarters)) })),
    packs: packs.map((p) => ({ id: p.id, credits: p.quantity, left: p.status === 'active' ? p.creditsLeft : null, boughtAt: p.startsAt, endsAt: p.endsAt })),
  };
}

export const SPEND_DETAILS = ['countries', 'numbers'] as const;
export type SpendDetail = (typeof SPEND_DETAILS)[number];

export interface SpendDetailRow {
  day: string;
  /** The country code, or the number's id (null: without a number). */
  key: string | null;
  label: string | null;
  category: string;
  pricingType: string;
  volume: number;
  cost: number | null;
  currency: string | null;
  complete: boolean;
}

/** One line per day for the download: by country, or by number. Never both in one file: they are the same messages twice. */
export async function spendDetail(tx: TenantTransaction, accountId: string, range: AnalyticsRange, by: string,
  limit = SPEND_DETAIL_LIMIT): Promise<SpendDetailRow[]> {
  if (!(SPEND_DETAILS as readonly string[]).includes(by)) throw new AnalyticsInputError('Invalid detail');
  const rows = await tx.$queryRaw<{ day: string; key: string | null; label: string | null; category: string; pricing_type: string; volume: number;
    cost: number | null; currency: string | null; complete: boolean }[]>(by === 'countries' ? Prisma.sql`
    SELECT c.day::text AS day, country AS key, NULL AS label, category, pricing_type, volume::float8 AS volume, cost::float8 AS cost, currency, complete
    FROM (${countryRows(accountId, range)}) c ORDER BY c.day DESC, country, category, pricing_type LIMIT ${limit + 1}` : Prisma.sql`
    SELECT n.day::text AS day, n.number AS key, w.display_name AS label, n.category, n.pricing_type, n.volume::float8 AS volume,
      n.cost::float8 AS cost, n.currency, n.complete
    FROM (${numberRows(accountId, range)}) n LEFT JOIN whatsapp_config w ON w.account_id=${acc(accountId)} AND w.id=n.number::uuid
    ORDER BY n.day DESC, n.number NULLS LAST, n.category, n.pricing_type LIMIT ${limit + 1}`);
  if (rows.length > limit) throw new AnalyticsRangeError('Too many lines for one download', 'range_too_long');
  return rows.map((r) => ({ day: r.day, key: r.key, label: r.label, category: r.category, pricingType: r.pricing_type,
    volume: Number(r.volume), cost: money(r.cost), currency: r.currency, complete: r.complete }));
}
