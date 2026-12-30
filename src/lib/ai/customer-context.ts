/**
 * What the AI auto-reply may know about the shop and this customer, read before the model call
 * (batch 5). A fixed, read-only provider: the caller passes a tenant transaction, the customer's
 * contact id and their latest message; the result is a short plain-text block (at most
 * CUSTOMER_CONTEXT_MAX_CHARS) that the prompt quotes as untrusted data (see buildAgentSystemPrompt).
 *
 * Sections, in order:
 *   - products: products the public shop shows (shop_product_live, a priced live variant, a published
 *     shop that is not "coming soon") whose name or category matches a word of the message, with the
 *     price in the store currency, in stock or not, and the public product link;
 *   - orders: this contact's own latest orders (reference, delivery and payment state in plain words,
 *     total, the buyer's tracking link, the courier and its status when known);
 *   - bookings: customerBookingContext (src/lib/appointments/ai-context.ts).
 *
 * loadCustomerContextWithPhotos (v1.5-e, only while the AI may send files) also gives each product line with a usable
 * photo a short id (P1 to P3), and reads the products named earlier in the chat when the latest message names none.
 * A usable photo is a JPG or PNG in this workspace's own storage; a picture that is only a web address is left out,
 * because Meta reads an address after it accepted the message, and a bad one would lose the answer with it.
 *
 * loadCustomerContextForReply (v1.5-f, while the agent may sell) also lists the sellable variants of those products as
 * short ids S1 to S6 (in stock, priced, unarchived; at most 3 per product): the AI may show them as product cards or put
 * them in a cart. Names and prices come from this read, never from the model. A variant is card-eligible when its SKU is
 * the retailer id of a visible product in the newest catalogue linked to the conversation's number (catalog-send.ts), and that
 * catalogue product's stored price is the shop price (same amount; the store currency when it has one). A card shows Meta's
 * catalogue price while the AI's text quotes the shop price, so a card whose price is unknown or differs is never offered: the
 * item can still go as a cart or product link, whose page reads the shop price.
 *
 * Strictly the contact's own data: never another customer's, never staff notes, tags, costs, SKUs,
 * phone numbers or addresses. Every query filters on account_id and runs in the caller's tenant
 * transaction. A fixed number of queries whatever the message or the order count (no per-row queries).
 */
import type { PrismaClient } from '@prisma/client';
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { appOrigin } from '@/lib/auth/csrf';
import { customerBookingContext } from '@/lib/appointments/ai-context';
import { formatMoney } from '@/lib/format/money';
import { orderTrackingPath, orderTrackingToken } from '@/lib/commerce/order-tracking-token';
import { likeContains, likePrefix } from '@/lib/commerce/shop-insights-rules';
import { PUBLIC_SHOP_PATH } from '@/lib/commerce/shop-templates';
import { fulfilmentState, orderRef, paymentState, type FulfilmentState, type PaymentState } from '@/lib/commerce/order-state';
import type { OrderStatus, RefundState } from '@/lib/commerce/order-format';
import { isStoreOrderSource } from '@/lib/commerce/store-order';
import { defaultLocationQuantity } from '@/lib/commerce/stock-rules';
import { aiOrderTakingEnabled } from './rich-replies-flag';
import { logAiEvent } from './log';
import { mediaObjectUrl } from '@/lib/storage/client';
import type { ChatMessage } from './types';

export const CUSTOMER_CONTEXT_MAX_CHARS = 1500;
const MAX_PRODUCTS = 3;
const MAX_ORDERS = 3;
const MAX_KEYWORDS = 6;
const MAX_EARLIER_KEYWORDS = 12;
/** The picture types the AI sends: WhatsApp shows these as a photo. */
export const PHOTO_TYPES = ['image/jpeg', 'image/png'];
const NAME_CHARS = 80;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'you', 'your', 'have', 'has', 'any', 'are', 'can', 'what', 'when', 'where', 'which', 'how', 'much',
  'many', 'with', 'this', 'that', 'there', 'please', 'want', 'need', 'price', 'cost', 'stock', 'available', 'buy', 'order',
  'does', 'did', 'was', 'will', 'from', 'about', 'some', 'get', 'hello', 'thanks', 'thank', 'yes', 'not', 'but', 'its', 'also',
  'still', 'tell', 'show', 'send', 'more', 'all', 'our', 'mine', 'just', 'like', 'know', 'okay', 'hii', 'hey',
]);

/**
 * Words that ask for a picture or point at "that one" rather than name a product (photo path only): "send pic" must not
 * find "Spicy Chips", nor "can I see that one" find "Seeds" or "Phone Case".
 */
const PHOTO_REQUEST_WORDS = new Set([
  'photo', 'photos', 'pic', 'pics', 'picture', 'pictures', 'image', 'images', 'img', 'imgs', 'snap', 'snaps', 'see', 'one', 'ones',
  'its', 'look', 'looks', 'share', 'bhejo', 'bhej', 'dikhao', 'dikha', 'foto', 'fotos', 'imagen', 'imagenes', 'imagem', 'imagens',
  'item', 'product', 'again', 'here', 'now', 'then', 'those', 'these', 'them',
]);

/** productKeywords without the photo-request and pointing words. */
export function photoPathKeywords(text: string, max = MAX_KEYWORDS): string[] {
  return productKeywords(text, Number.MAX_SAFE_INTEGER).filter((w) => !PHOTO_REQUEST_WORDS.has(w)).slice(0, max);
}

/**
 * LIKE patterns for the photo path: a word of three or four letters must start a word of the name or category
 * ("pic" finds "Pic Frame", never "Spicy"); a longer word may sit anywhere, as in the plain path.
 */
export function photoPathPatterns(words: readonly string[]): string[] {
  return words.flatMap((w) => (w.length <= 4 ? [likePrefix(w), `% ${likePrefix(w)}`] : [likeContains(w)]));
}

/** Up to six distinct search words of a message: letters and digits, three characters or more, common words dropped. */
export function productKeywords(text: string, max = MAX_KEYWORDS): string[] {
  const words = text.normalize('NFKC').toLowerCase().slice(0, 500).match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words.filter((w) => !STOPWORDS.has(w) && w.length <= 40))].slice(0, max);
}

/** What was said just before the customer's latest message: their two messages before it, then our last answer (no links). */
export function earlierProductText(messages: readonly ChatMessage[]): string {
  const latest = messages.findLastIndex((m) => m.role === 'user');
  const before = messages.slice(0, Math.max(0, latest));
  const said = (role: ChatMessage['role'], count: number) => before.filter((m) => m.role === role).slice(-count).reverse()
    .map((m) => m.content.replace(/https?:\/\/\S+/gi, ' ').slice(0, 150));
  return [...said('user', 2), ...said('assistant', 1)].join(' ');
}

/** One line of merchant text for the block: control characters and line breaks removed, clipped. */
const plain = (value: string | null | undefined, max = NAME_CHARS): string =>
  (value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// The English wording of the screens' order labels (messages/en.json Sales.orders.ful / Sales.orders.pay),
// keyed by the shared order states in order-state.ts. The model replies in the customer's language.
const FULFILMENT_WORDS: Record<FulfilmentState, string> = {
  new: 'received', confirmed: 'confirmed', partlyShipped: 'partly shipped', shipped: 'shipped', delivered: 'delivered',
  cancelled: 'cancelled', expired: 'expired (not paid in time)', review: 'payment being checked',
};
const PAYMENT_WORDS: Record<PaymentState, string> = {
  paid: 'paid', pending: 'waiting for payment', refunded: 'refunded', partlyRefunded: 'partly refunded', cod: 'cash on delivery',
};

interface ShopRow { handle: string | null; currency: string | null }
/** A product's photo one reply may send. `link` is the private proxy address; it never reaches the model or a browser. */
export interface ProductPhoto { id: string; name: string; productId: string; mediaId: string; link: string }
interface ProductLine { id: string; name: string; line: string }
/**
 * A shop variant one reply may show as a card or put in a cart (v1.5-f). `retailerId` is set only when a product card can
 * show it; `productUrl` is the public product page.
 */
export interface SellItem {
  id: string; productId: string; variantId: string; name: string; sku: string; retailerId: string | null; productUrl: string
}
interface SellLine { item: SellItem; line: string }
const MAX_ITEMS = 6;
const MAX_VARIANTS_PER_PRODUCT = 3;
interface ProductRow { id: string; name: string; min_minor: bigint; max_minor: bigint; in_stock: boolean }
interface OrderRow {
  id: string; external_id: string | null; source: string; external_number: string | null; status: OrderStatus; refund_state: RefundState | null; payment_method: string | null;
  paid_at: Date | null; finished_at: Date | null; currency: string; total_minor: bigint | null; courier_name: string | null; tracking_status: string | null;
}

async function productLines(tx: TenantTransaction, accountId: string, shop: ShopRow, patterns: string[]): Promise<ProductLine[]> {
  if (!shop.handle || !patterns.length) return [];
  // The shop's own read rules (as in shop-search.ts): live products with a priced, unarchived variant. Ranked by how
  // many words match the name or category; only the top few products' variants are read.
  const rows = await tx.$queryRaw<ProductRow[]>`
    SELECT m.id::text AS id, m.name, min(v.price_minor) AS min_minor, max(v.price_minor) AS max_minor,
      bool_or(COALESCE(shop_variant_availability(v.account_id, v.id), 1) > 0) AS in_stock
    FROM (
      SELECT p.id, p.name, (SELECT count(*) FROM unnest(${patterns}::text[]) AS w(pattern)
          WHERE p.name ILIKE w.pattern ESCAPE '\\' OR COALESCE(c.name, '') ILIKE w.pattern ESCAPE '\\') AS score
      FROM shop_products p
      LEFT JOIN shop_categories c ON c.account_id=p.account_id AND c.id=p.category_id AND c.archived_at IS NULL
      WHERE p.account_id=${accountId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at)
        AND EXISTS (SELECT 1 FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL AND v.price_minor IS NOT NULL)
        AND EXISTS (SELECT 1 FROM unnest(${patterns}::text[]) AS w(pattern)
          WHERE p.name ILIKE w.pattern ESCAPE '\\' OR COALESCE(c.name, '') ILIKE w.pattern ESCAPE '\\')
      ORDER BY score DESC, p.name, p.id
      LIMIT ${MAX_PRODUCTS}
    ) m
    JOIN shop_variants v ON v.account_id=${accountId}::uuid AND v.product_id=m.id AND v.archived_at IS NULL AND v.price_minor IS NOT NULL
    GROUP BY m.id, m.name, m.score
    ORDER BY m.score DESC, m.name, m.id`;
  const origin = appOrigin();
  return rows.map((p) => {
    const low = shop.currency ? formatMoney(p.min_minor, shop.currency) : '';
    const price = !low ? 'price on request' : p.min_minor === p.max_minor ? low : `from ${low}`;
    const name = plain(p.name);
    return { id: p.id, name, line: `- ${name}: ${price}, ${p.in_stock ? 'in stock' : 'out of stock'}, ${origin}${PUBLIC_SHOP_PATH}${shop.handle}/p/${p.id}` };
  });
}

/** The first usable photo of each product, as P1 to P3 in the order of the lines. One query whatever the rows. */
async function productPhotos(tx: TenantTransaction, accountId: string, products: ProductLine[]): Promise<ProductPhoto[]> {
  if (!products.length) return [];
  const rows = await tx.$queryRaw<{ product_id: string; media_id: string; bucket: string; object_key: string }[]>`
    SELECT DISTINCT ON (i.product_id) i.product_id::text AS product_id, m.id::text AS media_id, m.bucket, m.object_key
    FROM shop_product_images i
    JOIN media_objects m ON m.account_id=i.account_id AND m.id=i.media_id AND m.deleted_at IS NULL AND m.content_type = ANY(${PHOTO_TYPES}::text[])
    WHERE i.account_id=${accountId}::uuid AND i.product_id = ANY(${products.map((p) => p.id)}::uuid[])
    ORDER BY i.product_id, i.position, i.id`;
  const found = new Map(rows.map((r) => [r.product_id, r]));
  return products.flatMap((p) => {
    const row = found.get(p.id);
    return row ? [{ name: p.name, productId: p.id, mediaId: row.media_id, link: mediaObjectUrl(row.bucket, row.object_key) }] : [];
  }).map((photo, i) => ({ id: `P${i + 1}`, ...photo }));
}

/** Whether the public shop still shows this photo, read right before it is sent. */
export async function productPhotoLive(ctx: TenantContext, photo: ProductPhoto, db?: PrismaClient): Promise<boolean> {
  const rows = await withTenant(ctx, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM shop_products p
    JOIN shop_product_images i ON i.account_id=p.account_id AND i.product_id=p.id AND i.media_id=${photo.mediaId}::uuid
    JOIN media_objects m ON m.account_id=i.account_id AND m.id=i.media_id AND m.deleted_at IS NULL AND m.content_type = ANY(${PHOTO_TYPES}::text[])
    WHERE p.account_id=${ctx.accountId}::uuid AND p.id=${photo.productId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at)
      AND EXISTS (SELECT 1 FROM shop_storefronts s WHERE s.account_id=p.account_id AND s.published AND s.access_mode <> 'coming_soon')
    LIMIT 1`, db);
  return rows.length > 0;
}

/**
 * The sellable variants of these products as S1 to S6, in the order of the product lines. One query whatever the rows.
 * The card's catalogue is the newest one linked to the conversation's own number, as catalog-send.ts prepare reads it;
 * a conversation without a number gets no cards.
 */
async function sellItems(tx: TenantTransaction, accountId: string, conversationId: string, shop: ShopRow,
  products: readonly { id: string; name: string }[]): Promise<SellLine[]> {
  if (!products.length || !shop.handle || !shop.currency) return [];
  const rows = await tx.$queryRaw<{ variant_id: string; product_id: string; sku: string; option_values: unknown; price_minor: bigint; retailer_id: string | null }[]>`
    WITH catalog AS (
      SELECT wc.id FROM conversations c
      JOIN whatsapp_catalogs wc ON wc.account_id=c.account_id AND wc.whatsapp_config_id=c.whatsapp_config_id
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid
      ORDER BY wc.created_at DESC LIMIT 1
    )
    SELECT x.variant_id, x.product_id, x.sku, x.option_values, x.price_minor, m.retailer_id
    FROM (
      SELECT v.account_id, v.id::text AS variant_id, v.product_id::text AS product_id, v.sku, v.option_values, v.price_minor,
        row_number() OVER (PARTITION BY v.product_id ORDER BY v.position, v.id) AS rn
      FROM shop_variants v
      WHERE v.account_id=${accountId}::uuid AND v.product_id = ANY(${products.map((p) => p.id)}::uuid[])
        AND v.archived_at IS NULL AND v.price_minor IS NOT NULL
        AND COALESCE(shop_variant_availability(v.account_id, v.id), 1) > 0
    ) x
    LEFT JOIN LATERAL (
      SELECT pr.retailer_id FROM products pr
      WHERE pr.account_id=x.account_id AND pr.retailer_id=x.sku AND NOT pr.is_hidden AND pr.catalog_row_id=(SELECT id FROM catalog)
        AND pr.price_minor = x.price_minor AND (pr.currency IS NULL OR upper(pr.currency) = upper(${shop.currency}))
      LIMIT 1
    ) m ON true
    WHERE x.rn <= ${MAX_VARIANTS_PER_PRODUCT}`;
  const origin = appOrigin();
  const order = new Map(products.map((p, i) => [p.id, i]));
  const sorted = rows.filter((r) => order.has(r.product_id))
    .sort((a, b) => order.get(a.product_id)! - order.get(b.product_id)!).slice(0, MAX_ITEMS);
  // v1.5-g: where each item is in stock, for a workspace with more than one active location (information only).
  const branches = aiOrderTakingEnabled() ? await branchNames(tx, accountId, sorted.map((r) => r.variant_id)) : new Map<string, string[]>();
  return sorted.map((r, i) => {
    const product = products[order.get(r.product_id)!];
    const options = Object.values((r.option_values ?? {}) as Record<string, unknown>).filter((v) => typeof v === 'string' && v.trim()).join(', ');
    const name = plain(options ? `${product.name} (${options})` : product.name);
    const item: SellItem = {
      id: `S${i + 1}`, productId: r.product_id, variantId: r.variant_id, name, sku: r.sku, retailerId: r.retailer_id,
      productUrl: `${origin}${PUBLIC_SHOP_PATH}${shop.handle}/p/${r.product_id}`,
    };
    const at = branches.get(r.variant_id);
    return { item, line: `- ${item.id} ${name}: ${formatMoney(r.price_minor, shop.currency!)}${r.retailer_id ? ', card' : ''}${at?.length ? `, at: ${at.join(', ')}` : ''}` };
  });
}

/** Branch names shown per sell item: at most this many, each cut to BRANCH_NAME_CHARS. */
export const MAX_BRANCHES = 3;
const BRANCH_NAME_CHARS = 40;

/**
 * The active stock locations holding each variant (quantity above 0), at most MAX_BRANCHES in list order, or an empty map
 * when the workspace has one active location or none. The default location holds on_hand minus the other locations
 * (defaultLocationQuantity); a variant with no stock row (made to order) is listed nowhere. One query, bounded by the
 * 6 items and the 200-location cap stock-locations.ts uses.
 */
async function branchNames(tx: TenantTransaction, accountId: string, variantIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!variantIds.length) return out;
  const rows = await tx.$queryRaw<{ variant_id: string; name: string; is_default: boolean; active: boolean; quantity: number | null; on_hand: number | null }[]>`
    WITH locs AS (
      SELECT s.id, s.name, s.is_default, s.active, s.position, s.created_at FROM stock_locations s
      WHERE s.account_id=${accountId}::uuid ORDER BY s.is_default DESC, s.position, s.created_at, s.id LIMIT 200
    )
    SELECT v.variant_id, locs.name, locs.is_default, locs.active, l.quantity, i.on_hand
    FROM unnest(${[...variantIds]}::uuid[]) AS v(variant_id)
    CROSS JOIN locs
    LEFT JOIN stock_location_levels l ON l.account_id=${accountId}::uuid AND l.location_id=locs.id AND l.variant_id=v.variant_id
    LEFT JOIN inventory_levels i ON i.account_id=${accountId}::uuid AND i.variant_id=v.variant_id
    WHERE (SELECT count(*) FROM locs WHERE active) > 1
    ORDER BY v.variant_id, locs.is_default DESC, locs.position, locs.created_at, locs.id`;
  const byVariant = new Map<string, typeof rows>();
  for (const r of rows) byVariant.set(String(r.variant_id), [...(byVariant.get(String(r.variant_id)) ?? []), r]);
  for (const [variantId, locs] of byVariant) {
    const onHand = locs[0].on_hand;
    if (onHand === null) continue;
    const elsewhere = locs.filter((l) => !l.is_default).map((l) => Number(l.quantity ?? 0));
    const names = locs.filter((l) => l.active && (l.is_default ? defaultLocationQuantity(Number(onHand), elsewhere) : Number(l.quantity ?? 0)) > 0)
      .map((l) => plain(l.name, BRANCH_NAME_CHARS)).filter(Boolean).slice(0, MAX_BRANCHES);
    if (names.length) out.set(variantId, names);
  }
  return out;
}

async function orderLines(tx: TenantTransaction, accountId: string, contactId: string, handle: string | null): Promise<string[]> {
  // The newest live parcel per order in the same query (split shipments: the newest one's courier is shown).
  const rows = await tx.$queryRaw<OrderRow[]>`
    SELECT o.id::text AS id, o.external_id, o.source, o.external_number, o.status, o.refund_state, o.payment_method, o.paid_at, o.finished_at, o.currency, o.total_minor,
      s.courier_name, s.tracking_status
    FROM orders o
    LEFT JOIN LATERAL (
      SELECT courier_name, tracking_status FROM order_shipments
      WHERE account_id=o.account_id AND order_id=o.id AND create_state NOT IN ('failed','cancelled')
      ORDER BY created_at DESC LIMIT 1
    ) s ON true
    WHERE o.account_id=${accountId}::uuid AND o.contact_id=${contactId}::uuid
    ORDER BY o.created_at DESC, o.id
    LIMIT ${MAX_ORDERS}`;
  const origin = appOrigin();
  return rows.map((o) => {
    const reference = plain(orderRef(o), 41);
    const parts = [`- Order ${reference}: ${o.finished_at && !o.paid_at ? 'chat cart, already ordered in the online shop'
      : `${FULFILMENT_WORDS[fulfilmentState(o.status)]}, ${PAYMENT_WORDS[paymentState(o)]}`}`,
      `total ${formatMoney(o.total_minor, o.currency) || 'to be confirmed'}`];
    if (o.courier_name || o.tracking_status) {
      parts.push(`courier ${[plain(o.courier_name, 60), o.tracking_status ? plain(o.tracking_status.replace(/_/g, ' '), 40) : ''].filter(Boolean).join(', ')}`);
    }
    // A Shopify or WooCommerce order is followed in that store, not on our own shop's tracking page.
    if (handle && !isStoreOrderSource(o.source)) parts.push(`tracking ${origin}${orderTrackingPath(handle, orderTrackingToken(accountId, o.id))}`);
    return parts.join(', ');
  });
}

/**
 * The customer-context block for one auto-reply, or null when there is nothing to say.
 * Read-only; the caller runs it inside withTenant for the workspace.
 */
export async function buildCustomerContext(tx: TenantTransaction, accountId: string, contactId: string, latestText: string): Promise<string | null> {
  return (await readCustomerContext(tx, accountId, contactId, latestText, null)).block;
}

export interface CustomerContextWithPhotos { block: string | null; photos: ProductPhoto[] }
export interface CustomerContextForReply extends CustomerContextWithPhotos { items: SellItem[] }

/** The same block with photo ids on the product lines, and the photos behind those ids. */
export async function buildCustomerContextWithPhotos(tx: TenantTransaction, accountId: string, contactId: string, latestText: string, earlierText: string): Promise<CustomerContextWithPhotos> {
  const { block, photos } = await readCustomerContext(tx, accountId, contactId, latestText, { earlierText, photos: true, items: null });
  return { block, photos };
}

/** What a reply may read: `photos` adds photo ids (v1.5-e), `items` the shop items of this conversation (v1.5-f). */
interface ReplyOptions { earlierText: string; photos: boolean; items: { conversationId: string } | null }

/**
 * The shop a customer can reach: published and not "coming soon" (a password shop still sells over WhatsApp,
 * as visitorMayEnterTx 'inbound' allows), with the store currency.
 */
async function readShopRow(tx: TenantTransaction, accountId: string): Promise<ShopRow> {
  const [shop] = await tx.$queryRaw<ShopRow[]>`
    SELECT (SELECT handle FROM shop_storefronts WHERE account_id=${accountId}::uuid AND published AND access_mode <> 'coming_soon') AS handle,
      (SELECT currency FROM commerce_settings WHERE account_id=${accountId}::uuid) AS currency`;
  return shop ?? { handle: null, currency: null };
}

async function readCustomerContext(tx: TenantTransaction, accountId: string, contactId: string, latestText: string,
  opts: ReplyOptions | null): Promise<CustomerContextForReply> {
  const shopRow = await readShopRow(tx, accountId);
  let heading = 'Products matching the customer\'s message (price, stock, link):';
  let products: ProductLine[];
  let photos: ProductPhoto[] = [];
  let sell: SellLine[] = [];
  if (!opts) {
    products = await productLines(tx, accountId, shopRow, productKeywords(latestText).map(likeContains));
  } else {
    // Photo-request and pointing words never search ("send pic" is not "Spicy Chips"); short words match word starts.
    const latestWords = photoPathKeywords(latestText);
    products = latestWords.length ? await productLines(tx, accountId, shopRow, photoPathPatterns(latestWords)) : [];
    // "Send me the photo" names no product: the one talked about just before is meant.
    if (!products.length) {
      heading = 'Products talked about earlier in this chat (price, stock, link):';
      products = await productLines(tx, accountId, shopRow, photoPathPatterns(photoPathKeywords(opts.earlierText, MAX_EARLIER_KEYWORDS)));
    }
    if (opts.photos) {
      photos = await productPhotos(tx, accountId, products);
      products = products.map((p) => {
        const photo = photos.find((x) => x.productId === p.id);
        return photo ? { ...p, line: `${p.line}, photo ${photo.id}` } : p;
      });
    }
    if (opts.items) sell = await sellItems(tx, accountId, opts.items.conversationId, shopRow, products);
  }
  const sections: Array<[string, string[]]> = [
    [heading, products.map((p) => p.line)],
    ['Items you may show as cards or put in a cart (id, item, price):', sell.map((s) => s.line)],
    ['This customer\'s latest orders (newest first):', await orderLines(tx, accountId, contactId, shopRow.handle)],
  ];
  const booking = (await customerBookingContext(tx, accountId, contactId) ?? '').split('\n').map((line) => plain(line, 300)).filter(Boolean);
  sections.push(['This customer\'s bookings:', booking]);
  const block = clampSections(sections);
  // Only a photo whose line the model can see.
  const lines = new Set(block?.split('\n'));
  return {
    block,
    photos: photos.filter((photo) => products.some((p) => p.id === photo.productId && lines.has(p.line))),
    items: sell.filter((s) => lines.has(s.line)).map((s) => s.item),
  };
}

/** Whole lines only, within the cap: a section's heading is kept only with at least one of its lines. */
export function clampSections(sections: Array<[string, string[]]>, max = CUSTOMER_CONTEXT_MAX_CHARS): string | null {
  const out: string[] = [];
  let used = 0;
  for (const [heading, lines] of sections) {
    let headed = false;
    for (const line of lines) {
      const cost = (out.length ? 1 : 0) + line.length + (headed ? 0 : heading.length + 1);
      if (used + cost > max) break;
      if (!headed) { out.push(heading); headed = true; }
      out.push(line);
      used += cost;
    }
  }
  return out.length ? out.join('\n') : null;
}

/**
 * The auto-reply's entry point: the block for this customer, read as the worker in the workspace's
 * tenant, or null. Best-effort: a failed read never costs the reply (and nothing of the message is logged).
 */
export async function loadCustomerContext(accountId: string, contactId: string, latestText: string): Promise<string | null> {
  try {
    return await withTenant({ accountId, role: 'owner' },
      (tx) => buildCustomerContext(tx, accountId, contactId, latestText), getWorkerPrisma())
  } catch (error) {
    console.warn('[ai customer-context] unavailable', { error: error instanceof Error ? error.name : 'unknown' })
    return null
  }
}

/**
 * loadCustomerContext for a reply that may send a product photo (v1.5-e) or sell shop items (v1.5-f). Best-effort in
 * the same way.
 */
export async function loadCustomerContextForReply(accountId: string, contactId: string, conversationId: string, latestText: string,
  earlierText: string, wants: { photos: boolean; items: boolean }): Promise<CustomerContextForReply> {
  try {
    return await withTenant({ accountId, role: 'owner' }, (tx) => readCustomerContext(tx, accountId, contactId, latestText,
      { earlierText, photos: wants.photos, items: wants.items ? { conversationId } : null }), getWorkerPrisma())
  } catch (error) {
    console.warn('[ai customer-context] unavailable', { error: error instanceof Error ? error.name : 'unknown' })
    return { block: null, photos: [], items: [] }
  }
}

/** loadCustomerContext for a reply that may send a product photo (v1.5-e). Best-effort in the same way. */
export async function loadCustomerContextWithPhotos(accountId: string, contactId: string, latestText: string, earlierText: string): Promise<CustomerContextWithPhotos> {
  try {
    return await withTenant({ accountId, role: 'owner' },
      (tx) => buildCustomerContextWithPhotos(tx, accountId, contactId, latestText, earlierText), getWorkerPrisma())
  } catch (error) {
    console.warn('[ai customer-context] unavailable', { error: error instanceof Error ? error.name : 'unknown' })
    return { block: null, photos: [] }
  }
}

/**
 * v1.5-i: what the AI may know in a website chat. A visitor is anonymous (its identity is never trusted, even after a
 * pre-chat form), so this is the public catalogue only: products matching the message, with price, stock and shop link.
 * No orders, bookings, photos or sell items, and by design no contact id. Best-effort in the same way (no content logged).
 */
export async function loadPublicCatalogueContext(accountId: string, latestText: string): Promise<string | null> {
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const shop = await readShopRow(tx, accountId);
      const products = await productLines(tx, accountId, shop, productKeywords(latestText).map(likeContains));
      return clampSections([['Products matching the visitor\'s message (price, stock, link):', products.map((p) => p.line)]]);
    }, getWorkerPrisma())
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'catalogue_context_failed', accountId, error })
    return null
  }
}
