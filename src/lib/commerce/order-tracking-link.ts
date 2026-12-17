/** The buyer's tracking path for an order (store plan Phase 5); kept apart so storefront.ts can use it without an import cycle. */
import type { TenantTransaction } from '@/lib/db/tenant';
import { orderTrackingPath, orderTrackingToken } from './order-tracking-token';
import { shopBaseUrlTx } from './shop-base-url';
import { shortShopPath } from './shop-domain-config';

const publishedShop = (tx: TenantTransaction, accountId: string) =>
  tx.shop_storefronts.findFirst({ where: { account_id: accountId, published: true }, select: { handle: true } });

/** '/s/<handle>/track/<token>', or null when the workspace has no published shop. */
export async function orderTrackingPathTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<string | null> {
  const row = await publishedShop(tx, accountId);
  return row ? orderTrackingPath(row.handle, orderTrackingToken(accountId, orderId)) : null;
}

/** The same page as an absolute address for a message: on the shop's own address when it has one (v1.4-f). */
export async function orderTrackingUrlTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<string | null> {
  const row = await publishedShop(tx, accountId);
  if (!row) return null;
  const path = orderTrackingPath(row.handle, orderTrackingToken(accountId, orderId));
  return `${await shopBaseUrlTx(tx, accountId, row.handle)}${shortShopPath(path, row.handle)}`;
}
