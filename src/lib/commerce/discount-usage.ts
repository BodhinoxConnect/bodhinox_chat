/**
 * How many orders used each automatic discount, discount rule and gift rule. Orders keep the name and kind of what was
 * applied (orders.discount_details) and gift lines their variant, so two rules with one name share a count: that only
 * makes the page more careful about deleting. Cancelled and expired orders are not counted.
 */
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import type { DiscountUsage } from './discount-list';

export async function loadDiscountUsage(ctx: TenantContext): Promise<DiscountUsage> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    const rows = await tx.$queryRaw<{ key: string; n: number }[]>`
      SELECT (d->>'kind') || ':' || (d->>'name') AS key, count(DISTINCT o.id)::int AS n
      FROM orders o CROSS JOIN LATERAL jsonb_array_elements(o.discount_details) d
      WHERE o.account_id=${ctx.accountId}::uuid AND o.discount_details IS NOT NULL AND o.status NOT IN ('cancelled','expired')
      GROUP BY 1
      UNION ALL
      SELECT 'gift:' || i.variant_id::text, count(DISTINCT i.order_id)::int
      FROM order_items i JOIN orders o ON o.account_id=i.account_id AND o.id=i.order_id
      WHERE i.account_id=${ctx.accountId}::uuid AND i.is_gift AND i.variant_id IS NOT NULL AND o.status NOT IN ('cancelled','expired')
      GROUP BY 1
      LIMIT 2000`;
    return Object.fromEntries(rows.filter((r) => r.key).map((r) => [r.key, r.n]));
  });
}
