import { askShopify } from './admin-api';
import { isShopDomain } from './oauth';

/**
 * Whether variants can be bought in the store right now (backlog 340). Every field needs read_products, which the product sync has:
 * https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ProductVariant and .../Product, .../InventoryItem. The quantity is what the online
 * channels can sell (never null), not the stock of every location.
 */
export const SHOPIFY_VARIANTS_QUERY =
  'query VariantsForSale($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id availableForSale inventoryPolicy sellableOnlineQuantity '
  + 'inventoryItem { tracked } product { status requiresSellingPlan onlineStoreUrl } } } }';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** For each variant for sale: how many can be bought, Infinity when the store does not count or sells on without stock. */
export type VariantsForSale = { kind: 'ok'; forSale: Map<string, number> } | { kind: 'denied' | 'retry' };

/**
 * For sale: Shopify says so, the product is active or unlisted, it is in the Online Store (a cart link opens that one) and it is not sold by
 * subscription only (a cart link cannot carry a selling plan). An answer we cannot read is no answer (`retry`).
 */
export async function fetchVariantsForSale(
  input: { shop: string; accessToken: string; variantIds: readonly string[]; fetchImpl?: typeof fetch },
): Promise<VariantsForSale> {
  if (!isShopDomain(input.shop) || !input.variantIds.every((id) => /^\d{1,20}$/.test(id))) throw new Error('Invalid Shopify variants');
  const ids = input.variantIds.map((id) => `gid://shopify/ProductVariant/${id}`);
  const answer = await askShopify(input, SHOPIFY_VARIANTS_QUERY, { ids });
  if (answer.kind !== 'ok') return { kind: answer.kind };
  const { nodes } = answer.data;
  if (!Array.isArray(nodes) || nodes.length !== ids.length) return { kind: 'retry' };
  const forSale = new Map<string, number>();
  for (const [i, node] of nodes.entries()) {
    if (node === null) continue;
    const variant = obj(node), product = obj(variant.product);
    if (variant.id !== ids[i] || typeof variant.availableForSale !== 'boolean' || typeof variant.sellableOnlineQuantity !== 'number'
      || typeof product.status !== 'string') return { kind: 'retry' };
    if (!variant.availableForSale || !['ACTIVE', 'UNLISTED'].includes(product.status) || product.requiresSellingPlan !== false || !product.onlineStoreUrl) continue;
    const counted = obj(variant.inventoryItem).tracked !== false && variant.inventoryPolicy !== 'CONTINUE';
    forSale.set(input.variantIds[i], counted ? variant.sellableOnlineQuantity : Infinity);
  }
  return { kind: 'ok', forSale };
}
