// Where checkout links come from, and what became of them (backlog 313 c). Behind CLICK_DETAILS_ENABLED: off, neither column is written
// (issueSessionTx, the public view route) nor shown.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import type { AnalyticsRange } from '@/lib/analytics/range';
import { errorCode } from '@/lib/broadcasts/failed-tags';

/** storefront_sessions.source. order: the pay link of an order made in the chat. shop: a buyer checking out in the public shop. */
export const CHECKOUT_LINK_SOURCES = ['flow', 'ai', 'team', 'order', 'quote', 'shop'] as const;
export type CheckoutLinkSource = (typeof CHECKOUT_LINK_SOURCES)[number];

/** Whether a first load of this link is still to be written. Read with the page, so later loads start no second transaction. */
export async function awaitsFirstOpenTx(tx: TenantTransaction, accountId: string, sessionId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM storefront_sessions WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid
    AND opened_at IS NULL AND source IS NOT NULL AND purpose<>'status'`;
  return rows.length > 0;
}

/**
 * Writes the first load of a checkout link's page, once. In its own transaction as the worker role, and it never throws: the page is
 * already loaded. Its version stays, so a change the buyer makes meanwhile is not refused. A held row is left for the next load.
 * Kept only where the report shows it: not for a link without a source (from before the switch), nor for one that only shows an
 * order's status.
 */
export async function markLinkOpened(accountId: string, sessionId: string): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
      await tx.$executeRaw`UPDATE storefront_sessions SET opened_at=now()
        WHERE account_id=${accountId}::uuid AND id=${sessionId}::uuid AND opened_at IS NULL AND source IS NOT NULL AND purpose<>'status'`;
    }, getWorkerPrisma(), { timeoutMs: 5_000 });
  } catch (error) {
    console.error('[storefront] first open not stored', { category: error instanceof Error ? error.name : 'Error', code: errorCode(error) });
  }
}

export interface CheckoutLinkRow {
  /** Null: made before the switch was on, so not known. */
  source: CheckoutLinkSource | null;
  made: number;
  /** Null without a source: opening is not measured for them. */
  opened: number | null;
  /** Never counts the pay link of an order, because the order was there first: null for that source, left out of the not known ones. */
  ordered: number | null;
  paid: number;
}

/** Checkout links made in the period and what became of them until now. Only sources that made one; not known last. Counts only. */
export async function checkoutLinkReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange): Promise<CheckoutLinkRow[]> {
  const rows = await tx.$queryRaw<{ source: CheckoutLinkSource | null; made: number; opened: number; ordered: number; paid: number }[]>`
    SELECT s.source, count(*)::int AS made, count(s.opened_at)::int AS opened, 
      count(s.order_id) FILTER (WHERE s.purpose<>'order')::int AS ordered, count(o.paid_at)::int AS paid
    FROM storefront_sessions s LEFT JOIN orders o ON o.account_id=s.account_id AND o.id=s.order_id
    WHERE s.account_id=${accountId}::uuid AND s.purpose<>'status'
      AND s.created_at >= ${range.from.toISOString()}::timestamptz AND s.created_at < ${range.to.toISOString()}::timestamptz
    GROUP BY s.source`;
  const rank = (source: CheckoutLinkSource | null) => (source ? CHECKOUT_LINK_SOURCES.indexOf(source) : CHECKOUT_LINK_SOURCES.length);
  return rows.sort((a, b) => rank(a.source) - rank(b.source)).map((row) => ({
    ...row,
    opened: row.source ? row.opened : null,
    ordered: row.source === 'order' ? null : row.ordered,
  }));
}
