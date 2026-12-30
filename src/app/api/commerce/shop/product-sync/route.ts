// PUT /api/commerce/shop/product-sync (admins) — keep the products of a connected store in sync, or stop (backlog 333).
//      { platform: 'shopify' | 'woocommerce', store_id (WooCommerce), on: false }
//      { platform, store_id, on: true, mode: 'prices' | 'everything', stock: boolean, consumer_key?, consumer_secret?, keep_key? }
//      A WooCommerce key is taken only with keep_key: true (the admin agrees that it is kept, encrypted, until the sync is off). It can be
//      left out while one is stored. 200 { status } like GET /api/commerce/shop/platform-import, never with a key.
//      404 while PRODUCT_SYNC_ENABLED is off, except for turning a sync off. 409 platform_not_connected / shopify_scope_missing / woo_https_required.
export const runtime = 'nodejs';

import { platformStatus } from '@/lib/commerce/catalogue/platform-import-job';
import { asBody, CatalogueError, isId } from '@/lib/commerce/catalogue/products';
import { productSyncEnabled, saveProductSync, type ProductSyncInput, type SyncStoreRef } from '@/lib/commerce/catalogue/product-sync';
import { SYNC_MODES } from '@/lib/commerce/catalogue/product-sync-plan';
import { catalogueErrorResponse, inTenant, json, mutationLimit, readJson, staffCaller } from '../_lib/http';

function parseInput(raw: unknown): ProductSyncInput {
  const b = asBody(raw);
  let store: SyncStoreRef;
  if (b.platform === 'shopify') store = { platform: 'shopify' };
  else if (b.platform !== 'woocommerce') throw new CatalogueError('invalid', 'platform');
  else if (!isId(b.store_id)) throw new CatalogueError('invalid', 'store_id');
  else store = { platform: 'woocommerce', storeId: b.store_id };
  if (b.on === false) return { ...store, on: false };
  if (b.on !== true) throw new CatalogueError('invalid', 'on');
  const mode = SYNC_MODES.find((m) => m === b.mode);
  if (!mode) throw new CatalogueError('invalid', 'mode');
  if (typeof b.stock !== 'boolean') throw new CatalogueError('invalid', 'stock');
  let key: { key: string; secret: string } | null = null;
  if (store.platform === 'woocommerce' && (b.consumer_key !== undefined || b.consumer_secret !== undefined)) {
    if (typeof b.consumer_key !== 'string') throw new CatalogueError('invalid', 'consumer_key');
    if (typeof b.consumer_secret !== 'string') throw new CatalogueError('invalid', 'consumer_secret');
    if (b.keep_key !== true) throw new CatalogueError('invalid', 'keep_key');
    key = { key: b.consumer_key.trim(), secret: b.consumer_secret.trim() };
  }
  return { ...store, on: true, mode, stock: b.stock, key };
}

export async function PUT(request: Request) {
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const input = parseInput(await readJson(request));
    if (input.on && !productSyncEnabled()) throw new CatalogueError('not_found');
    await saveProductSync({ ...caller.tenant, userId: caller.userId }, input);
    return json({ status: await inTenant(caller, (tx) => platformStatus(tx, caller.accountId)) });
  } catch (error) {
    return catalogueErrorResponse(error);
  }
}
