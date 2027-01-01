/**
 * Shop automation results (v1.4-k): what each shop automation sent, the orders that followed and what the messages cost.
 * On only when SHOP_AUTOMATION_RESULTS_ENABLED is exactly "true" (web, read at run time). Read-only. The one definition:
 *
 * Counting
 * - Period: the message was sent in [range.from, range.to). Its orders are followed for ATTRIBUTION_WINDOW_DAYS after that, even past
 *   the period's end, so orders belong to the messages of the period and recent days can still grow.
 * - sent: recorded as sent, unless its chat message later failed (Meta reports a failed marketing message afterwards).
 *   failed: recorded as failed, or its chat message failed. unclear: the outcome is unknown and nobody has settled it. An admin's
 *   "It was sent" in Needs review makes it sent, at the time it went out, not at the review (a win-back and the
 *   single cart reminder only if this switch was on then: needs-review/review.ts).
 *   Skipped and blocked messages were never sent and are not shown.
 * - Orders that count: a paid state (ATTRIBUTED_ORDER_STATUSES) and countsAsRevenueSql. Revenue is the order total less refunds,
 *   never below zero, per currency. Currencies are never added together. The same as campaign sales.
 *
 * Attribution
 * - R1 Last touch: an order goes to the latest delivered "claiming" message its contact received in the 7 days before the order was
 *   placed (at <= created_at and at > created_at - 7 days). Ties go to the higher ref.
 * - R2 Claiming: cart, browse, win-back, reorder and review messages, and the abandoned checkout reminders of a connected store.
 * - R3 Shop match: cart and browse reminders claim only orders that are not from Shopify or WooCommerce; a store's checkout reminder
 *   only that store's kind of order; win-back, reorder and review any order. Last touch is decided among those that may claim it.
 * - R4 A cash on delivery question is about an order that exists: it is credited with it once the order is confirmed and counts,
 *   unless a claiming message already took the order.
 * - R5 Store order updates (created, paid, shipped, cancelled) never claim an order: else a "shipped" notice would take the sale
 *   from a cart reminder. Their orders, revenue and rate are null.
 * - R6 An order is credited once, so the rows add up to the totals.
 * - R7 Recovery rate: messages that won at least one order / sent. Null when nothing was sent, or under R5.
 * Campaign sales (Broadcasts) is a separate report that may credit the same order: never add the two.
 *
 * Message cost is an estimate. The ledgers hold no message id, so sends and chat messages are paired one to
 * one by contact, template (store events) and time; a billable message is priced at the workspace's own last-30-day rate at Meta. A
 * send without a match still counts as sent.
 *
 * outbound_intents is not used: accepted and failed rows are deleted after 30 days, and this report covers up to 366.
 */
import { Prisma } from '@prisma/client';
import { prefixesToCountries } from '@/lib/analytics/campaign-cost';
import { estimateFromRates, ownRateRows } from '@/lib/analytics/message-costs';
import type { AnalyticsRange } from '@/lib/analytics/range';
import { ATTRIBUTED_ORDER_STATUSES, ATTRIBUTION_WINDOW_DAYS } from '@/lib/broadcasts/attribution';
import type { TenantTransaction } from '@/lib/db/tenant';
import { minorFromDb, minorToDecimalString } from './money';
import { csvRow } from './order-export';
import { countsAsRevenueSql } from './revenue-cohort';
import { STORE_ORDER_SOURCES } from './store-order';

export function shopAutomationResultsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.SHOP_AUTOMATION_RESULTS_ENABLED === 'true';
}

/**
 * cart_reminder:<1-3>, browse_reminder, winback, product_pick, repeat_purchase, review_request, cod_confirm, store:<source>:checkout_abandoned:<1-3>
 * or store:<source>:<order event>.
 */
export type AutomationKey = string;

export interface AutomationRevenue { currency: string; minor: number; orders: number }
export interface AutomationSpend { currency: string; /** Major units, as Meta's figures. */ total: number }

export interface AutomationResultRow {
  key: AutomationKey;
  sent: number;
  failed: number;
  unclear: number;
  /** Null for order updates, which never claim an order (R5). */
  orders: number | null;
  revenue: AutomationRevenue[] | null;
  /** 0 to 1. */
  recoveryRate: number | null;
  /** Estimated. Null when unknown; empty when every message was free. */
  spend: AutomationSpend[] | null;
  /** Sent messages whose cost is not known. */
  unpriced: number;
}

export interface AutomationResults {
  /** Only automations with a sent, failed or unclear message in the period, in AUTOMATION_ORDER. */
  rows: AutomationResultRow[];
  totals: { sent: number; failed: number; unclear: number; orders: number; revenue: AutomationRevenue[]; spend: AutomationSpend[] | null; unpriced: number };
}

const ORDER_UPDATES = ['order_created', 'order_paid', 'order_fulfilled', 'order_cancelled'] as const;

export const AUTOMATION_ORDER: readonly AutomationKey[] = [
  'cart_reminder:1', 'cart_reminder:2', 'cart_reminder:3', 'browse_reminder', 'winback', 'product_pick', 'repeat_purchase', 'review_request', 'cod_confirm',
  ...STORE_ORDER_SOURCES.flatMap((source) => [1, 2, 3].map((step) => `store:${source}:checkout_abandoned:${step}`)),
  ...STORE_ORDER_SOURCES.flatMap((source) => ORDER_UPDATES.map((event) => `store:${source}:${event}`)),
];

const rank = (key: AutomationKey) => {
  const i = AUTOMATION_ORDER.indexOf(key);
  return i < 0 ? AUTOMATION_ORDER.length : i;
};
export const compareAutomationKeys = (a: AutomationKey, b: AutomationKey) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);

/** R5: a store's order update. */
const isOrderUpdate = (key: AutomationKey) => ORDER_UPDATES.some((event) => key.startsWith('store:') && key.endsWith(`:${event}`));

/** One figure of the query. a/b: outcome | currency | category and 4-digit phone prefix. */
export interface AutomationFigure {
  section: 'count' | 'won' | 'orders' | 'billable' | 'unknown_cost';
  key: AutomationKey;
  a: string;
  b: string;
  n: number;
  minor: number;
}

const DAY = 86_400_000;

/** How many sends to one contact within the same minutes can each still find their own chat message. */
const MATCH_ROUNDS = 4;

/**
 * The CTEs that pair sends with chat messages one to one. In each round every send without a message asks for its best free candidate
 * and every message takes one send: the one whose template it is, then one with a recorded send time, then the nearest. Store events
 * planned within the same minute go in the order they were planned. Who loses asks again in the next round.
 */
function matchRounds(): Prisma.Sql {
  const rounds = Array.from({ length: MATCH_ROUNDS }, (_, i) => Prisma.raw(`match_${i + 1}`));
  const free = (round: number) => rounds.slice(0, round).map((earlier) => Prisma.sql`
          AND NOT EXISTS (SELECT 1 FROM ${earlier} e WHERE e.ref=c.ref) AND NOT EXISTS (SELECT 1 FROM ${earlier} e WHERE e.message_id=c.message_id)`);
  const ctes = rounds.map((name, i) => Prisma.sql`${name} AS (
      SELECT DISTINCT ON (a.message_id) a.* FROM (
        SELECT DISTINCT ON (c.ref) c.* FROM candidates c
        WHERE true ${Prisma.join([Prisma.empty, ...free(i)], '')}
        ORDER BY c.ref, c.name_rank, c.distance, c.message_id
      ) a
      ORDER BY a.message_id, a.name_rank, a.template_only, CASE WHEN a.template_only THEN floor(a.distance / 60) ELSE a.distance END, a.anchor, a.ref
    )`);
  return Prisma.sql`${Prisma.join(ctes, ', ')}, matched AS (${Prisma.join(rounds.map((name) => Prisma.sql`SELECT * FROM ${name}`), ' UNION ALL ')})`;
}

async function loadFigures(tx: TenantTransaction, accountId: string, range: AnalyticsRange): Promise<AutomationFigure[]> {
  const at = (date: Date) => Prisma.sql`${date.toISOString()}::timestamptz`;
  const account = Prisma.sql`${accountId}::uuid`;
  const from = at(range.from), to = at(range.to);
  // Messages from outside the period can still take an order away, so the candidates cover every order that could count:
  // orders up to 2 days before the period (a cash on delivery question follows its order) and their 7 days before that.
  const lowerDate = new Date(range.from.getTime() - (ATTRIBUTION_WINDOW_DAYS + 2) * DAY);
  const upperDate = new Date(range.to.getTime() + ATTRIBUTION_WINDOW_DAYS * DAY);
  const lower = at(lowerDate), upper = at(upperDate);
  const statuses = [...ATTRIBUTED_ORDER_STATUSES], stores = [...STORE_ORDER_SOURCES];
  const outcome = (status: Prisma.Sql) => Prisma.sql`CASE ${status} WHEN 'sent' THEN 'sent' WHEN 'failed' THEN 'failed' ELSE 'unclear' END`;
  // The time of a settled row is just after its send. settled_at, where a ledger has it, is not moved by a contact merge.
  // An admin's "It was sent" settles a row at the review, maybe days later, and such a send has no chat message. The row's claim, just
  // before the send, then dates it (claimed_at). NULL: the anchor is already the time of the send.
  const none = Prisma.sql`NULL::timestamptz`;
  const settled = (anchor: Prisma.Sql, claimed = none) => Prisma.sql`${anchor} AS anchor, ${anchor} - interval '10 minutes' AS lo,
        ${anchor} + interval '1 minute' AS hi, ${claimed} AS claimed_at`;
  /** Rows that may be dated in [lower, upper); the date itself is decided in touches. */
  const near = (anchor: Prisma.Sql, claimed = none) => Prisma.sql`${anchor} >= ${lower} AND LEAST(${anchor}, ${claimed}) < ${upper}`;
  const unnamed = Prisma.sql`NULL::text AS template_name`;
  const nudgeAt = Prisma.sql`COALESCE(n.settled_at, n.updated_at)`;
  const followupAt = Prisma.sql`COALESCE(f.settled_at, f.updated_at)`;
  const eventAt = Prisma.sql`COALESCE(e.scheduled_for, e.created_at)`;
  // An admin who marks an unclear order message as sent sets resolved_at and leaves the status; the row's own time is then created_at.
  const orderMessageAt = Prisma.sql`CASE WHEN m.resolved_at IS NULL THEN m.updated_at ELSE m.created_at END`;

  const rows = await tx.$queryRaw<{ section: AutomationFigure['section']; key: string; a: string; b: string; n: bigint; minor: bigint }[]>`
    WITH raw AS (
      -- Cart reminder series.
      SELECT 'cart_reminder:' || r.step AS key, 'sr:' || r.session_id || ':' || r.step AS ref, s.contact_id, NULL::uuid AS order_id,
        ${outcome(Prisma.sql`r.status`)} AS outcome, ${settled(Prisma.sql`r.updated_at`, Prisma.sql`r.created_at`)}, false AS template_only, true AS claims, 'own' AS scope,
        ${unnamed}
      FROM storefront_session_reminders r
      JOIN storefront_sessions s ON s.account_id=r.account_id AND s.id=r.session_id
      WHERE r.account_id=${account} AND r.status IN ('sent','failed','outcome_unknown') AND ${near(Prisma.sql`r.updated_at`, Prisma.sql`r.created_at`)}
      UNION ALL
      -- The single cart reminder. reminded_at is its job's start. Step 1 of a series writes these columns too, so it is left out here.
      SELECT 'cart_reminder:1', 'ss:' || s.id, s.contact_id, NULL::uuid,
        CASE WHEN s.reminded_at IS NOT NULL THEN 'sent' WHEN s.reminder_skip='provider_rejected' THEN 'failed' ELSE 'unclear' END,
        COALESCE(s.reminded_at, s.created_at), COALESCE(s.reminded_at, s.created_at) - interval '1 minute',
        COALESCE(s.reminded_at, s.created_at) + interval '10 minutes', ${none}, false, true, 'own', ${unnamed}
      FROM storefront_sessions s
      WHERE s.account_id=${account} AND (s.reminded_at IS NOT NULL OR s.reminder_skip IN ('provider_rejected','outcome_unknown'))
        AND COALESCE(s.reminded_at, s.created_at) >= ${lower} AND COALESCE(s.reminded_at, s.created_at) < ${upper}
        AND NOT EXISTS (SELECT 1 FROM storefront_session_reminders r WHERE r.account_id=s.account_id AND r.session_id=s.id AND r.step=1)
      UNION ALL
      -- BROWSE_NUDGE_KIND, WINBACK_NUDGE_KIND and PRODUCT_PICK_KIND (written out: their modules bring in the senders).
      SELECT n.kind, 'n:' || n.id, n.contact_id, NULL::uuid, ${outcome(Prisma.sql`n.status`)}, ${settled(nudgeAt, Prisma.sql`n.created_at`)}, false, true,
        CASE n.kind WHEN 'browse_reminder' THEN 'own' ELSE 'any' END, ${unnamed}
      FROM contact_nudges n
      WHERE n.account_id=${account} AND n.kind IN ('browse_reminder','winback','product_pick') AND n.status IN ('sent','failed','outcome_unknown')
        AND ${near(nudgeAt, Prisma.sql`n.created_at`)}
      UNION ALL
      SELECT m.kind, 'om:' || m.id, o.contact_id, m.order_id,
        CASE WHEN m.status='outcome_unknown' AND m.resolved_at IS NOT NULL THEN 'sent' ELSE ${outcome(Prisma.sql`m.status`)} END, ${settled(orderMessageAt)},
        false, m.kind <> 'cod_confirm', 'any', ${unnamed}
      FROM order_messages m
      JOIN orders o ON o.account_id=m.account_id AND o.id=m.order_id
      WHERE m.account_id=${account} AND m.kind IN ('cod_confirm','repeat_purchase','review_request') AND m.status IN ('sent','failed','outcome_unknown')
        AND ${near(orderMessageAt)}
      UNION ALL
      -- Store event rules: no send time is stored, so the planned time stands in when no chat message matches.
      SELECT 'store:' || e.source || ':' || e.event || CASE e.event WHEN 'checkout_abandoned' THEN ':1' ELSE '' END, 'ce:' || e.id, e.contact_id, NULL::uuid,
        CASE e.status WHEN 'scheduled' THEN 'unclear' ELSE e.status END, ${eventAt}, ${eventAt},
        -- A rule that sends by SMS (v2.3-b) has no chat message: an empty period, so none is taken for it.
        ${eventAt} + CASE WHEN u.sms_template_id IS NULL THEN interval '30 minutes' ELSE interval '-1 second' END, ${none},
        true, e.event='checkout_abandoned', e.source, u.template_name
      FROM commerce_events e
      LEFT JOIN commerce_event_rules u ON u.account_id=e.account_id AND u.source=e.source AND u.event=e.event
      WHERE e.account_id=${account} AND (e.status IN ('sent','failed') OR (e.status='scheduled' AND e.reason='outcome_unknown'))
        AND e.created_at >= ${lower} - interval '31 days' AND e.created_at < ${upper} AND ${near(eventAt)}
      UNION ALL
      -- A waiting step has no reason. An unclear one keeps 'scheduled' with one, which a later stop of the series may replace.
      SELECT 'store:' || e.source || ':' || e.event || ':' || f.step, 'cf:' || f.event_id || ':' || f.step, e.contact_id, NULL::uuid,
        CASE f.status WHEN 'scheduled' THEN 'unclear' ELSE f.status END, ${settled(followupAt, Prisma.sql`f.scheduled_for`)}, true, true, e.source,
        u.followups -> (f.step - 2)::int ->> 'template_name'
      FROM commerce_event_followups f
      JOIN commerce_events e ON e.account_id=f.account_id AND e.id=f.event_id
      LEFT JOIN commerce_event_rules u ON u.account_id=e.account_id AND u.source=e.source AND u.event=e.event
      WHERE f.account_id=${account} AND e.event='checkout_abandoned' AND (f.status IN ('sent','failed') OR (f.status='scheduled' AND f.reason IS NOT NULL))
        AND ${near(followupAt, Prisma.sql`f.scheduled_for`)}
    ), candidates AS MATERIALIZED (
      -- The bot messages of the contact around the send: a store event's own template first, then the nearest. As many as there are
      -- rounds are enough: a send loses at most one per round.
      SELECT raw.ref, raw.template_only, raw.anchor, m.*
      FROM raw
      CROSS JOIN LATERAL (
        SELECT x.id AS message_id, x.created_at AS message_at, x.status AS message_status, x.pricing_category, x.pricing_billable,
          CASE WHEN raw.template_name IS NULL THEN 1 WHEN x.template_name=raw.template_name THEN 0 ELSE 2 END AS name_rank,
          abs(extract(epoch FROM x.created_at - raw.anchor)) AS distance
        FROM conversations v
        JOIN messages x ON x.account_id=v.account_id AND x.conversation_id=v.id
        WHERE raw.outcome='sent' AND v.account_id=${account} AND v.contact_id=raw.contact_id AND v.channel='whatsapp'
          AND x.created_at BETWEEN raw.lo AND raw.hi AND x.sender_type='bot' AND NOT x.ai_generated
          AND (NOT raw.template_only OR x.content_type='template')
        ORDER BY name_rank, distance, x.id LIMIT ${MATCH_ROUNDS}
      ) m
    ), ${matchRounds()}, touches AS (
      SELECT t.key, t.ref, t.contact_id, t.order_id, t.claims, t.scope, COALESCE(h.message_at, LEAST(t.anchor, t.claimed_at)) AS at,
        CASE WHEN h.message_status='failed' THEN 'failed' ELSE t.outcome END AS outcome, h.pricing_category, h.pricing_billable
      FROM raw t
      LEFT JOIN matched h ON h.ref=t.ref
    ), orders_in AS (
      SELECT o.id, o.contact_id, o.source, o.currency, o.created_at, o.cod_confirmation,
        greatest(COALESCE(o.total_minor, o.subtotal_minor, 0) - o.amount_refunded_minor, 0) AS net
      FROM orders o
      WHERE o.account_id=${account} AND o.created_at >= ${from} - interval '2 days' AND o.created_at < ${upper}
        AND o.status = ANY(${statuses}::text[]) AND ${countsAsRevenueSql}
    ), credited AS (
      -- R1 to R4 in one join: a claiming message first (claims DESC), then the latest; a cash on delivery question only for its own order.
      SELECT DISTINCT ON (o.id) t.key, t.ref, t.at, o.currency, o.net
      FROM orders_in o
      JOIN touches t ON t.contact_id=o.contact_id AND t.outcome='sent' AND CASE WHEN t.claims THEN
          t.at <= o.created_at AND t.at > o.created_at - make_interval(days => ${ATTRIBUTION_WINDOW_DAYS})
          AND CASE t.scope WHEN 'any' THEN true WHEN 'own' THEN o.source <> ALL(${stores}::text[]) ELSE o.source=t.scope END
          AND t.order_id IS DISTINCT FROM o.id
        ELSE t.key='cod_confirm' AND t.order_id=o.id AND o.cod_confirmation='confirmed' END
      ORDER BY o.id, t.claims DESC, t.at DESC, t.ref DESC
    ), wins AS (
      SELECT * FROM credited WHERE at >= ${from} AND at < ${to}
    ), period AS (
      SELECT * FROM touches WHERE at >= ${from} AND at < ${to}
    )
    SELECT 'count' AS section, key, outcome AS a, '' AS b, count(*) AS n, 0::bigint AS minor FROM period GROUP BY key, outcome
    UNION ALL
    SELECT 'won', key, '', '', count(DISTINCT ref), 0 FROM wins GROUP BY key
    UNION ALL
    SELECT 'orders', key, currency, '', count(*), sum(net)::bigint FROM wins GROUP BY key, currency
    UNION ALL
    SELECT 'unknown_cost', key, '', '', count(*), 0 FROM period WHERE outcome='sent' AND pricing_billable IS NULL GROUP BY key
    UNION ALL
    SELECT 'billable', p.key, COALESCE(p.pricing_category, ''),
      CASE WHEN c.phone_normalized ~ '^[0-9]{8,15}$' THEN left(c.phone_normalized, 4) ELSE '' END, count(*), 0
    FROM period p
    LEFT JOIN contacts c ON c.account_id=${account} AND c.id=p.contact_id
    WHERE p.outcome='sent' AND p.pricing_billable
    GROUP BY 2, 3, 4`;
  return rows.map((r) => ({ ...r, n: Number(r.n), minor: minorFromDb(r.minor) ?? 0 }));
}

type RateRows = Awaited<ReturnType<typeof ownRateRows>>;
/** Meta's lighter marketing category, priced as marketing until it has figures of its own. */
const FALLBACK_CATEGORY: Record<string, string> = { marketing_lite: 'marketing' };

function addSpend(into: Map<string, number>, { currency, total }: AutomationSpend) {
  into.set(currency, Math.round(((into.get(currency) ?? 0) + total) * 100) / 100);
}
const spendList = (spend: Map<string, number>): AutomationSpend[] =>
  [...spend].map(([currency, total]) => ({ currency, total })).sort((a, b) => b.total - a.total || a.currency.localeCompare(b.currency));
const byAmount = (a: AutomationRevenue, b: AutomationRevenue) => b.minor - a.minor || a.currency.localeCompare(b.currency);

/** Pure: the rows and totals from the query's figures and the workspace's own rates per Meta category. */
export function assembleResults(figures: readonly AutomationFigure[], ratesByCategory: Record<string, RateRows>): AutomationResults {
  const keys = [...new Set(figures.filter((f) => f.section === 'count').map((f) => f.key))].sort(compareAutomationKeys);
  const rows = keys.map((key): AutomationResultRow => {
    const mine = figures.filter((f) => f.key === key);
    const count = (outcome: string) => mine.filter((f) => f.section === 'count' && f.a === outcome).reduce((n, f) => n + f.n, 0);
    const total = (section: AutomationFigure['section']) => mine.filter((f) => f.section === section).reduce((n, f) => n + f.n, 0);
    const sent = count('sent');

    const spend = new Map<string, number>();
    let unpriced = total('unknown_cost');
    const billable = mine.filter((f) => f.section === 'billable');
    for (const category of new Set(billable.map((f) => f.a))) {
      const messages = billable.filter((f) => f.a === category);
      const own = ratesByCategory[category] ?? [];
      const rates = own.length ? own : ratesByCategory[FALLBACK_CATEGORY[category] ?? ''] ?? [];
      const estimate = estimateFromRates(rates, prefixesToCountries(messages.map((f) => ({ prefix: f.b, n: f.n }))));
      if (estimate) addSpend(spend, estimate);
      else unpriced += messages.reduce((n, f) => n + f.n, 0);
    }

    const claims = !isOrderUpdate(key);
    return {
      key, sent, failed: count('failed'), unclear: count('unclear'),
      orders: claims ? total('orders') : null,
      revenue: claims ? mine.filter((f) => f.section === 'orders').map((f) => ({ currency: f.a, minor: f.minor, orders: f.n })).sort(byAmount) : null,
      recoveryRate: claims && sent > 0 ? total('won') / sent : null,
      spend: spend.size ? spendList(spend) : sent > 0 && unpriced === 0 ? [] : null,
      unpriced,
    };
  });

  const sum = (pick: (row: AutomationResultRow) => number | null) => rows.reduce((n, row) => n + (pick(row) ?? 0), 0);
  const revenue = new Map<string, AutomationRevenue>();
  const spend = new Map<string, number>();
  for (const row of rows) {
    for (const r of row.revenue ?? []) {
      const was = revenue.get(r.currency);
      revenue.set(r.currency, { currency: r.currency, minor: (was?.minor ?? 0) + r.minor, orders: (was?.orders ?? 0) + r.orders });
    }
    for (const s of row.spend ?? []) addSpend(spend, s);
  }
  const sent = sum((r) => r.sent), unpriced = sum((r) => r.unpriced);
  return {
    rows,
    totals: {
      sent, failed: sum((r) => r.failed), unclear: sum((r) => r.unclear), orders: sum((r) => r.orders), revenue: [...revenue.values()].sort(byAmount),
      spend: spend.size ? spendList(spend) : sent > 0 && unpriced === 0 ? [] : null, unpriced,
    },
  };
}

/** The report for one period. Run it inside withTenant as an admin or owner (Meta's costs are admin-only under RLS). */
export async function automationResults(tx: TenantTransaction, accountId: string, range: AnalyticsRange): Promise<AutomationResults> {
  const figures = await loadFigures(tx, accountId, range);
  const categories = new Set(figures.filter((f) => f.section === 'billable' && f.a).map((f) => f.a));
  for (const category of [...categories]) if (FALLBACK_CATEGORY[category]) categories.add(FALLBACK_CATEGORY[category]);
  const rates: Record<string, RateRows> = {};
  for (const category of categories) rates[category] = await ownRateRows(tx, accountId, category);
  return assembleResults(figures, rates);
}

export const AUTOMATION_CSV_HEADER = ['automation', 'currency', 'sent', 'failed', 'unclear', 'orders', 'revenue', 'recovery_rate_percent',
  'estimated_message_cost', 'cost_currency', 'messages_without_cost'] as const;

/**
 * One line per automation and currency. The message counts and the rate are on an automation's first line only, so a column can be
 * summed. Keys and headers stay in English, like the GST file. Every cell goes through the formula guard.
 */
export function automationResultsCsv({ rows }: Pick<AutomationResults, 'rows'>): string {
  const lines = [csvRow(AUTOMATION_CSV_HEADER)];
  for (const row of rows) {
    const revenue = row.revenue ?? [], spend = row.spend ?? [];
    for (let i = 0; i < Math.max(1, revenue.length, spend.length); i++) {
      const first = i === 0, money = revenue[i], cost = spend[i];
      lines.push(csvRow([
        row.key, money?.currency, first ? row.sent : null, first ? row.failed : null, first ? row.unclear : null,
        money ? money.orders : first ? row.orders : null, money ? minorToDecimalString(money.minor, money.currency) : null,
        first && row.recoveryRate !== null ? Math.round(row.recoveryRate * 1000) / 10 : null,
        cost ? cost.total : first && row.spend ? 0 : null, cost?.currency, first ? row.unpriced : null,
      ]));
    }
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
