// What a workspace's WhatsApp messages cost at Meta (Analytics > Campaigns, owners and admins).
//
// Billable messages and cost come from Meta's own daily pricing analytics (whatsapp_message_costs,
// synced once a day by the worker, so they lag by up to a day); free messages are counted from the
// pricing object Meta puts on each delivered status webhook (messages.pricing_*). Meta bills the
// workspace directly; these are its approximate figures, never an invoice. Counts and money only.
//
// The campaign wizard's own-rate estimate (ownRateEstimate) prices recipients with the workspace's
// last 30 days at Meta: cost / volume of billable messages per category and country.

import type { TenantTransaction } from '@/lib/db/tenant';
import { countedDays, daysWithoutFigures } from './known-days';
import type { AnalyticsRange } from './range';

/** Where a workspace sees and pays its WhatsApp charges (Meta Billing Hub). */
export const META_BILLING_URL = 'https://business.facebook.com/latest/billing_hub/';

export interface MessageCostCategory {
  category: string;
  currency: string | null;
  /** Billable (regular) messages Meta delivered. */
  billable: number;
  /** Meta's approximate cost of them, in the currency's major unit; null when Meta reported none. */
  cost: number | null;
}

export interface MessageCostSummary {
  /** Per category and currency, most expensive first. */
  categories: MessageCostCategory[];
  /** Totals per currency (never added across currencies). */
  totals: { currency: string | null; billable: number; cost: number | null }[];
  /** Free messages from our status webhooks: Meta's pricing type for them. */
  free: { customerService: number; entryPoint: number; other: number };
  /** When Meta's figures were last read; null before the first sync. */
  syncedAt: string | null;
  /** The earliest day with stored figures (the first sync reads 35 days back); null without any. */
  firstDay: string | null;
  /** Days of the period whose figures are not known, only while the spend report is on and there are some: they are not in the sums. */
  missingDays?: number;
  billingUrl: string;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export async function messageCostSummary(tx: TenantTransaction, accountId: string, range: AnalyticsRange): Promise<MessageCostSummary> {
  const meta = await tx.$queryRaw<{ category: string; currency: string | null; billable: number; cost: number | null }[]>`
    SELECT category, currency, sum(volume)::float8 AS billable, sum(cost)::float8 AS cost
    FROM whatsapp_message_costs
    WHERE account_id=${accountId}::uuid AND pricing_type='regular' AND day BETWEEN ${range.startDay}::date AND ${range.endDay}::date
      AND ${countedDays()}
    GROUP BY category, currency`;
  const [synced] = await tx.$queryRaw<{ at: Date | null; first: string | null }[]>`
    SELECT max(synced_at) AS at, min(day)::text AS first FROM whatsapp_message_costs WHERE account_id=${accountId}::uuid AND ${countedDays()}`;
  const free = await tx.$queryRaw<{ pricing_type: string | null; n: number }[]>`
    SELECT pricing_type, count(*)::int AS n FROM messages
    WHERE account_id=${accountId}::uuid AND created_at >= ${range.from} AND created_at < ${range.to}
      AND pricing_category IS NOT NULL AND pricing_billable = false
    GROUP BY pricing_type`;
  const missingDays = await daysWithoutFigures(tx, accountId, range.startDay, range.endDay);

  const categories = meta
    .map((r) => ({ category: r.category, currency: r.currency, billable: Number(r.billable), cost: r.cost === null ? null : round(Number(r.cost)) }))
    .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.billable - a.billable || a.category.localeCompare(b.category));
  const totals = new Map<string | null, { currency: string | null; billable: number; cost: number | null }>();
  for (const c of categories) {
    const t = totals.get(c.currency) ?? { currency: c.currency, billable: 0, cost: null };
    t.billable += c.billable;
    if (c.cost !== null) t.cost = round((t.cost ?? 0) + c.cost);
    totals.set(c.currency, t);
  }
  const count = (type: string) => free.filter((r) => r.pricing_type === type).reduce((n, r) => n + Number(r.n), 0);
  const customerService = count('free_customer_service'), entryPoint = count('free_entry_point');
  return {
    categories,
    totals: [...totals.values()],
    free: { customerService, entryPoint, other: free.reduce((n, r) => n + Number(r.n), 0) - customerService - entryPoint },
    syncedAt: synced?.at ? new Date(synced.at).toISOString() : null,
    firstDay: synced?.first ?? null,
    ...(missingDays ? { missingDays } : {}),
    billingUrl: META_BILLING_URL,
  };
}

export interface OwnRateEstimate {
  currency: string;
  /** Estimated cost in the currency's major unit. */
  total: number;
  /** Recipients priced with their own country's rate, or the category's overall rate. */
  pricedRecipients: number;
  days: 30;
}

/** What Meta charged per country in one category over the workspace's last 30 days (billable messages with a known cost). */
export async function ownRateRows(tx: TenantTransaction, accountId: string, category: string):
  Promise<{ country: string; currency: string; volume: number; cost: number }[]> {
  const rows = await tx.$queryRaw<{ country: string; currency: string; volume: number; cost: number }[]>`
    SELECT country, currency, sum(volume)::float8 AS volume, sum(cost)::float8 AS cost FROM whatsapp_message_costs
    WHERE account_id=${accountId}::uuid AND category=${category} AND pricing_type='regular' AND cost IS NOT NULL
      AND currency IS NOT NULL AND volume > 0 AND day >= (now() AT TIME ZONE 'UTC')::date - 30
      AND ${countedDays()}
    GROUP BY country, currency`;
  return rows.map((r) => ({ ...r, volume: Number(r.volume), cost: Number(r.cost) }));
}

/**
 * Prices a campaign audience with the workspace's own last 30 days at Meta: each country's
 * cost / volume of billable messages in the category, else the category's overall rate. Null when
 * there is no billable history in the category (or RLS hides it: the figures are admin-only).
 */
export async function ownRateEstimate(tx: TenantTransaction, accountId: string, category: string,
  recipientsByCountry: Record<string, number>): Promise<OwnRateEstimate | null> {
  return estimateFromRates(await ownRateRows(tx, accountId, category), recipientsByCountry);
}

/** Pure: the estimate from per-country history (the currency with the most volume is used). */
export function estimateFromRates(rows: { country: string; currency: string; volume: number; cost: number }[],
  recipientsByCountry: Record<string, number>): OwnRateEstimate | null {
  const byCurrency = new Map<string, number>();
  for (const r of rows) byCurrency.set(r.currency, (byCurrency.get(r.currency) ?? 0) + r.volume);
  const currency = [...byCurrency.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  if (!currency) return null;
  const mine = rows.filter((r) => r.currency === currency);
  const volume = mine.reduce((n, r) => n + r.volume, 0);
  const overall = mine.reduce((n, r) => n + r.cost, 0) / volume;
  const rate = new Map(mine.map((r) => [r.country, r.cost / r.volume]));
  let total = 0, pricedRecipients = 0;
  for (const [country, n] of Object.entries(recipientsByCountry)) {
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    total += n * (rate.get(country) ?? overall);
    pricedRecipients += n;
  }
  return { currency, total: Math.round(total * 100) / 100, pricedRecipients, days: 30 };
}
