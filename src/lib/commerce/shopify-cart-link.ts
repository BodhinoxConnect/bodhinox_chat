/**
 * A WhatsApp cart finished in the workspace's Shopify store (backlog 340, behind SHOPIFY_CART_LINK_ENABLED).
 *
 * Out: checkout.ts sends one cart link, https://<shop>/cart/<variant>:<quantity>,... with our order id as a cart attribute
 * (https://shopify.dev/docs/apps/build/checkout/create-cart-permalinks). It is the same message, with the same send key, as the link to the
 * Bodhinox checkout, and orders.cart_checkout fixes which of the two a cart gets, so no cart ever gets both.
 *
 * All or nothing: every line must be a product of the connected store that is for sale now in that quantity. Our own copy says only which
 * variant it is and may be an hour old, so the store is asked just before sending. Otherwise no link goes out and the team is told.
 *
 * Back: a store order that carries the id closes the chat cart (finished_order_id, finished_at). The customer can change the attribute, so
 * it only links: nothing is paid, priced or sent because of it, and an id that is not an open cart of the same customer does nothing.
 * Logs carry nothing from here.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { isShopDomain } from '@/lib/integrations/shopify/oauth';
import { loadShopifyToken, ShopifyTokenUnavailableError } from '@/lib/integrations/shopify/store';
import { fetchVariantsForSale } from '@/lib/integrations/shopify/variants-for-sale';
import { LIVE_LINK_STATUSES } from '@/lib/payments/links';
import { LIVE_PAY_REQUEST_STATUSES } from '@/lib/payments/whatsapp-pay/requests';
import { queueCancelOpenPaymentsTx } from './order-lifecycle';
import { shopifyCartLinkEnabled, type CartCheckout } from './shopify-cart-flag';
import { orderReference } from './storefront';

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

// ------------------------------------------------------------ where the cart's link leads

/**
 * `off`: it already leads to Shopify and the switch is off now. `finished`: the customer already ordered in the store, or paid here.
 * `asked`: it would lead to Shopify, but the customer can pay for it here already (a payment link or a request in the chat).
 */
export type CartTarget = CartCheckout | 'off' | 'finished' | 'asked';

/**
 * Where this cart's one link leads. The first answer stays: whatever the setting says later (a retry, "send again" by the team), a cart
 * that was given one kind of link never gets the other. The order row lock makes two workers agree. A cart that already has a checkout
 * session here was given the Bodhinox link, also before the switch was on. A payment for the cart is made under the same lock and refuses a
 * cart that leads to Shopify (cart-to-store.ts), so it never has both.
 */
export async function cartTargetTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<CartTarget> {
  const enabled = shopifyCartLinkEnabled();
  const [cart] = enabled
    ? await tx.$queryRaw<{ target: CartCheckout | null; finished: boolean }[]>`SELECT cart_checkout AS target, (finished_at IS NOT NULL OR paid_at IS NOT NULL) AS finished FROM orders
        WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`
    : await tx.$queryRaw<{ target: CartCheckout | null; finished: boolean }[]>`SELECT cart_checkout AS target, finished_at IS NOT NULL AS finished FROM orders
        WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
  if (cart?.finished) return 'finished';
  if (!enabled) return cart?.target === 'shopify' ? 'off' : 'bodhinox';
  if (cart?.target) return cart.target === 'shopify' && await payableHereTx(tx, accountId, orderId) ? 'asked' : cart.target;
  const [found] = await tx.$queryRaw<{ session: boolean; setting: CartCheckout | null }[]>`SELECT
    EXISTS (SELECT 1 FROM storefront_sessions WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND purpose='order') AS session,
    (SELECT whatsapp_cart_checkout FROM commerce_settings WHERE account_id=${accountId}::uuid) AS setting`;
  const target = found.session ? 'bodhinox' : found.setting ?? 'bodhinox';
  if (target === 'shopify' && await payableHereTx(tx, accountId, orderId)) return 'asked';
  if (target !== 'none') await tx.$executeRaw`UPDATE orders SET cart_checkout=${target} WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
  return target;
}

/** The customer can pay for the cart here, or did and it is not settled yet. The caller holds the order's row lock. */
async function payableHereTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ asked: boolean }[]>`SELECT
    EXISTS (SELECT 1 FROM payment_links WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND status = ANY(${[...LIVE_LINK_STATUSES, 'paid']}::text[]))
    OR EXISTS (SELECT 1 FROM whatsapp_pay_requests WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid
      AND (status='paid' OR (status = ANY(${[...LIVE_PAY_REQUEST_STATUSES]}::text[]) AND (expires_at IS NULL OR expires_at>now())))) AS asked`;
  return row.asked;
}

// ------------------------------------------------------------ the link

export type LinkFailure = 'shopify_item_missing' | 'shopify_item_unavailable' | 'shopify_not_connected' | 'shopify_sync_off' | 'shopify_unreachable' | 'shopify_cart_too_long';
interface FailedLine { itemId: string; name: string }
export interface CartLine extends FailedLine { variantId: string; quantity: number }
export type CartLines = { ok: true; shop: string; lines: CartLine[] } | { ok: false; reason: LinkFailure; line: FailedLine | null };

/**
 * The cart's lines as variants of the connected store: our variant by the SKU of the line (unique in a workspace), then the store's variant
 * the product sync knows for it. Without a connected store, or while its sync is paused or off, no product is to blame and the reason says
 * that. Runs as the worker: agents cannot read the sync.
 */
export async function shopifyCartLinesTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<CartLines> {
  const rows = await tx.$queryRaw<{ item_id: string; name: string; quantity: number; variant_id: string | null; shop: string | null }[]>`
    SELECT i.id::text AS item_id, COALESCE(NULLIF(i.name,''), p.name, i.retailer_id, i.sku, '') AS name, i.quantity, x.source_variant_id AS variant_id, x.shop_domain AS shop
    FROM order_items i
    LEFT JOIN shop_variants v ON v.account_id=i.account_id AND v.sku=COALESCE(i.sku, i.retailer_id)
    LEFT JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
    LEFT JOIN LATERAL (
      SELECT s.source_variant_id, st.shop_domain FROM shop_variant_sources s
      JOIN shop_product_sync y ON y.account_id=s.account_id AND y.id=s.sync_id
      JOIN shopify_stores st ON st.account_id=y.account_id AND st.id=y.shopify_store_id
      WHERE s.account_id=i.account_id AND s.variant_id=v.id AND s.gone_at IS NULL AND y.status='on' AND st.uninstalled_at IS NULL
      ORDER BY st.installed_at DESC, st.id LIMIT 1) x ON true
    WHERE i.account_id=${accountId}::uuid AND i.order_id=${orderId}::uuid ORDER BY i.id`;
  const shop = rows.find((r) => r.shop)?.shop ?? null;
  const lost = rows.find((r) => !r.variant_id || r.shop !== shop);
  if (lost || !shop) {
    const [store] = await tx.$queryRaw<{ connected: boolean; syncing: boolean }[]>`SELECT count(*) > 0 AS connected, COALESCE(bool_or(EXISTS (
        SELECT 1 FROM shop_product_sync y WHERE y.account_id=st.account_id AND y.shopify_store_id=st.id AND y.status='on')), false) AS syncing
      FROM shopify_stores st WHERE st.account_id=${accountId}::uuid AND st.uninstalled_at IS NULL`;
    if (!store.syncing) return { ok: false, reason: store.connected ? 'shopify_sync_off' : 'shopify_not_connected', line: null };
    return { ok: false, reason: 'shopify_item_missing', line: lost ? { itemId: lost.item_id, name: lost.name } : null };
  }
  return { ok: true, shop, lines: rows.map((r) => ({ itemId: r.item_id, name: r.name, variantId: r.variant_id!, quantity: r.quantity })) };
}

/** The cart attribute that carries our order id. */
export const CART_ATTRIBUTE = 'bodhinox_order';
/** Shopify states no limit for these links. Its newer kind of link takes 2,048 bytes, so we stay below that. */
const MAX_URL = 2048;

const perVariant = (lines: readonly CartLine[]) => {
  const units = new Map<string, number>();
  for (const l of lines) units.set(l.variantId, (units.get(l.variantId) ?? 0) + l.quantity);
  return units;
};

/** The cart link, a product that is on two lines once with both quantities; null when it would be too long. */
export function shopifyCartUrl(shop: string, lines: readonly CartLine[], orderId: string): string | null {
  const units = perVariant(lines);
  if (!isShopDomain(shop) || !units.size || !UUID.test(orderId)
    || [...units].some(([id, n]) => !/^\d{1,20}$/.test(id) || !Number.isSafeInteger(n) || n < 1)) throw new Error('Invalid Shopify cart');
  const url = `https://${shop}/cart/${[...units].map(([id, n]) => `${id}:${n}`).join(',')}?${new URLSearchParams({ [`attributes[${CART_ATTRIBUTE}]`]: orderId })}`;
  return url.length <= MAX_URL ? url : null;
}

/** Asks the store whether the whole cart can be bought now and gives the link, or why there is none. Outside any transaction. */
export async function shopifyCheckoutLink(
  accountId: string, orderId: string, cart: { shop: string; lines: CartLine[] }, fetchImpl?: typeof fetch,
): Promise<{ ok: true; url: string } | { ok: false; reason: LinkFailure; line: FailedLine | null }> {
  const fail = (reason: LinkFailure, line: FailedLine | null = null) => ({ ok: false as const, reason, line });
  const url = shopifyCartUrl(cart.shop, cart.lines, orderId);
  if (!url) return fail('shopify_cart_too_long');
  let access: Awaited<ReturnType<typeof loadShopifyToken>>;
  try {
    access = await loadShopifyToken(accountId, { fetchImpl });
  } catch (error) {
    if (error instanceof ShopifyTokenUnavailableError) return fail('shopify_unreachable');
    throw error;
  }
  if (!access || access.shop !== cart.shop) return fail('shopify_not_connected');
  const units = perVariant(cart.lines);
  const answer = await fetchVariantsForSale({ ...access, variantIds: [...units.keys()], fetchImpl });
  if (answer.kind !== 'ok') return fail(answer.kind === 'denied' ? 'shopify_not_connected' : 'shopify_unreachable');
  const short = cart.lines.find((l) => (answer.forSale.get(l.variantId) ?? 0) < units.get(l.variantId)!);
  return short ? fail('shopify_item_unavailable', { itemId: short.itemId, name: short.name }) : { ok: true, url };
}

/** An order event's detail for a line: codes only are allowed there, so the item's id without dashes. The order page shows its name. */
const lineDetail = (itemId: string) => `item_${itemId.replaceAll('-', '')}`;

/**
 * No link: noted on the order (message, history) and told once to the owners and admins, with the product. Nothing when a link is on its
 * way or gone (another worker). A later attempt after "send again" updates the message.
 */
export async function shopifyLinkFailed(accountId: string, orderId: string, reason: LinkFailure, line: FailedLine | null): Promise<void> {
  await worker(accountId, async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
    const [sent] = await tx.$queryRaw<{ n: number }[]>`SELECT 1 AS n FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:order:${orderId}:checkout_link`}`;
    if (sent) return;
    await tx.$executeRaw`INSERT INTO order_messages(account_id,order_id,kind,status,reason)
      VALUES(${accountId}::uuid,${orderId}::uuid,'checkout_link','failed',${reason})
      ON CONFLICT (account_id,order_id,kind) DO UPDATE SET status=EXCLUDED.status,reason=EXCLUDED.reason,updated_at=now()
      WHERE order_messages.resolved_at IS NULL`;
    await tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,actor,detail)
      VALUES(${accountId}::uuid,${orderId}::uuid,'shopify_link_failed','system',${line ? lineDetail(line.itemId) : reason})`;
    const t = getT('Commerce.shopifyLinkFailed');
    const values = { reference: orderReference(orderId), reason: getT('Commerce.orders.timeline.messageReasons')(reason) };
    const body = (line?.name ? t('bodyProduct', { ...values, product: line.name.slice(0, 200) }) : t('body', values)).slice(0, 1000);
    await tx.$executeRaw`INSERT INTO notifications(account_id,user_id,type,title,body,link,dedupe_key)
      SELECT ${accountId}::uuid, m.user_id, 'payment_exception', ${t('title').slice(0, 200)}, ${body}, ${`/commerce/orders/${orderId}`}, ${`shopify-link-failed:${orderId}`}
      FROM account_memberships m WHERE m.account_id=${accountId}::uuid AND m.role IN ('owner','admin')
      ON CONFLICT DO NOTHING`;
  });
}

// ------------------------------------------------------------ the store order comes back

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Our order id from a Shopify order's note_attributes (what the customer sent, so only its form is believed), or null. */
export function cartReference(body: Record<string, unknown>): string | null {
  const list = Array.isArray(body.note_attributes) ? body.note_attributes.slice(0, 200) : [];
  const value = (list.find((a) => a && typeof a === 'object' && (a as { name?: unknown }).name === CART_ATTRIBUTE) as { value?: unknown } | undefined)?.value;
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

/**
 * Closes the chat cart that store order `storeOrderId` finished, in the transaction that saved that order (which holds its row). Only an
 * open, unpriced cart of the same workspace and the same customer that was given a Shopify link, once; one store order closes one cart. A
 * store order that is already cancelled closes nothing. A payment link or request that is still open for the cart is cancelled as for a
 * cancelled order; one paid meanwhile becomes a payment exception (settle.ts), never a paid cart.
 */
export async function finishChatCartTx(tx: TenantTransaction, accountId: string, storeOrderId: string, reference: string): Promise<boolean> {
  const closed = await tx.$queryRaw<{ id: string }[]>`
    UPDATE orders c SET finished_order_id=s.id, finished_at=now() FROM orders s
    WHERE c.account_id=${accountId}::uuid AND c.id=${reference}::uuid AND c.source='whatsapp' AND c.cart_checkout='shopify' AND c.finished_at IS NULL
      AND c.status IN ('new','confirmed') AND c.priced_at IS NULL AND c.paid_at IS NULL
      AND s.account_id=c.account_id AND s.id=${storeOrderId}::uuid AND s.source='shopify' AND s.status<>'cancelled' AND s.contact_id=c.contact_id
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.account_id=c.account_id AND o.finished_order_id=s.id)
    RETURNING c.id::text AS id`;
  if (!closed.length) return false;
  await tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,actor) VALUES(${accountId}::uuid,${reference}::uuid,'finished_in_store','customer')`;
  await queueCancelOpenPaymentsTx(tx, accountId, reference);
  return true;
}
