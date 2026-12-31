/**
 * Manual orders (Sales → Orders → New order). A member picks a customer and
 * catalogue variants with quantities; the server prices every line from the
 * Bodhinox catalogue (shop_variants.price_minor, tax from the variant or the
 * store default) and never trusts a price, name or total from the browser.
 *
 * One transaction as the signed-in member on the worker connection (orders
 * are inserted by the worker role only; app.user_id is the member, so the
 * history and audit name them):
 * - the contact must be in this workspace; the order is tied to the
 *   contact's latest conversation (for the payment link and updates);
 * - "Deliver to" (A07, 175): the browser names one of the contact's saved addresses and the order keeps a copy of it,
 *   for the parcel and the tax papers; the price stays the same and no delivery charge is added;
 * - the cart is priced with priceCart (no shipping, no coupon, online
 *   payment), with the customer's wholesale price list, the discount rules
 *   that reach them and the gift rules (Phase 8), exactly as their own
 *   checkout would; store credit and points are not spent here; a refusal
 *   is a 409 with its pricing code;
 * - tracked stock is reserved with no expiry (StockError out_of_stock ->
 *   409), committed when the payment settles, released when the order is
 *   cancelled (order-lifecycle closeOrderTx);
 * - the order is stored priced (money and lines frozen by the
 *   orders_priced_freeze triggers) in status confirmed, payment online;
 * - an order event (manual_created) and an audit row (ids and amounts only).
 *
 * The id is derived from (workspace, member, client_request_id), so a replayed
 * click returns the order it already made instead of a second one. Nothing is
 * sent to the customer here: the payment link goes through the payment links
 * API (its durable send path and the 24-hour window rule).
 */
import { requirePermission } from '@/lib/auth/permissions';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { orderEventTx } from '@/lib/payments/ledger';
import { LIVE_LINK_STATUSES } from '@/lib/payments/links';
import { likePattern } from './catalog';
import { minorFromDb } from './money';
import { asStaff, auditOrder, type StaffContext } from './order-lifecycle';
import { ORDER_LIMITS } from './order-format';
import { CART_LIMITS, normaliseCart, priceCart, type CartLine, type PricingRefusal, type Quote } from './pricing';
import { loadBuyerPricingTx } from './price-rules-store';
import { reserveTx, StockError } from './stock';
import { assertStoreOpenTx, loadVariants, seededUuid, type StorefrontAddress } from './storefront';
import { contactAddressTx } from './contact-addresses';
import { contactAddressesEnabled } from '@/lib/contacts/tools-flag';
import { loadBuyerSettingsTx } from './buyer-settings';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { instagramOrderFlowsEnabled } from '@/lib/flows/instagram-orders-flag';
import { MADE_IN_CHAT } from './order-state';
import { checkExtras } from './checkout-extras';
import { loadPricingSettings, StoreError } from './store-settings';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ManualOrderErrorCode = 'invalid' | 'contact_not_found' | 'address_not_found' | 'store_not_configured' | PricingRefusal;
export class ManualOrderError extends Error {
  constructor(readonly code: ManualOrderErrorCode, readonly status: number, readonly variantId?: string) {
    super(code);
    this.name = 'ManualOrderError';
  }
}

export interface ManualOrderInput {
  contactId: string;
  lines: CartLine[];
  note: string | null;
  clientRequestId: string;
  /** The inbox chat the order was made in; absent when it was made elsewhere. */
  conversationId?: string;
  /** "Deliver to" (A07, 175): one of this contact's saved addresses; the order keeps a copy. */
  addressId?: string;
}

/** Validate the POST body: { contact_id, conversation_id?, address_id? (while CONTACT_ADDRESSES_ENABLED is on), lines: [{ variant_id, qty }], note?, client_request_id }. Prices are never accepted. */
export function parseManualOrder(body: unknown): ManualOrderInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ManualOrderError('invalid', 400);
  const b = body as Record<string, unknown>;
  const allowed = new Set(['contact_id', 'conversation_id', 'lines', 'note', 'client_request_id', ...(contactAddressesEnabled() ? ['address_id'] : [])]);
  if (Object.keys(b).some((k) => !allowed.has(k))) throw new ManualOrderError('invalid', 400);
  if (typeof b.contact_id !== 'string' || !UUID.test(b.contact_id)) throw new ManualOrderError('invalid', 400);
  if (b.conversation_id !== undefined && (typeof b.conversation_id !== 'string' || !UUID.test(b.conversation_id))) throw new ManualOrderError('invalid', 400);
  if (b.address_id !== undefined && (typeof b.address_id !== 'string' || !UUID.test(b.address_id))) throw new ManualOrderError('invalid', 400);
  if (typeof b.client_request_id !== 'string' || !UUID.test(b.client_request_id)) throw new ManualOrderError('invalid', 400);
  if (!Array.isArray(b.lines) || b.lines.length === 0 || b.lines.length > CART_LIMITS.maxLines) throw new ManualOrderError('invalid', 400);
  const lines: CartLine[] = [];
  for (const raw of b.lines as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ManualOrderError('invalid', 400);
    const line = raw as Record<string, unknown>;
    if (Object.keys(line).some((k) => k !== 'variant_id' && k !== 'qty')) throw new ManualOrderError('invalid', 400);
    if (typeof line.variant_id !== 'string' || !UUID.test(line.variant_id)) throw new ManualOrderError('invalid', 400);
    if (typeof line.qty !== 'number' || !Number.isInteger(line.qty) || line.qty < 1 || line.qty > CART_LIMITS.maxQty)
      throw new ManualOrderError('invalid', 400);
    lines.push({ variantId: line.variant_id.toLowerCase(), qty: line.qty });
  }
  const merged = normaliseCart(lines);
  if (!merged) throw new ManualOrderError('invalid', 400);
  let note: string | null = null;
  if (b.note !== undefined && b.note !== null) {
    if (typeof b.note !== 'string' || b.note.trim().length > ORDER_LIMITS.noteMaxLength) throw new ManualOrderError('invalid', 400);
    note = b.note.trim() || null;
  }
  return { contactId: b.contact_id.toLowerCase(), lines: merged, note, clientRequestId: b.client_request_id.toLowerCase(),
    ...(typeof b.conversation_id === 'string' ? { conversationId: b.conversation_id.toLowerCase() } : {}),
    ...(typeof b.address_id === 'string' ? { addressId: b.address_id.toLowerCase() } : {}) };
}

/** The order id for a member's click: the same request id always maps to the same order. */
export const manualOrderId = (accountId: string, userId: string, clientRequestId: string): string =>
  seededUuid(`manual-order:${accountId}:${userId}:${clientRequestId}`);

function assertAgent(ctx: StaffContext): void {
  if (!ctx.role || !hasMinRole(ctx.role, 'agent')) throw new ForbiddenError('Insufficient workspace role');
}

/** Create the order (see the module comment). Returns its id and whether this call made it (false for a replay). */
export async function createManualOrder(ctx: StaffContext, input: ManualOrderInput, now = new Date()): Promise<{ orderId: string; created: boolean }> {
  assertAgent(ctx);
  await requirePermission(ctx, 'commerce.checkout');
  const orderId = manualOrderId(ctx.accountId, ctx.userId, input.clientRequestId);
  return asStaff(ctx, async (tx) => {
    const existing = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM orders
      WHERE account_id=${ctx.accountId}::uuid AND id=${orderId}::uuid`;
    if (existing[0]) return { orderId, created: false };

    const contact = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM contacts
      WHERE account_id=${ctx.accountId}::uuid AND id=${input.contactId}::uuid`;
    if (!contact[0]) throw new ManualOrderError('contact_not_found', 404);
    // Backlog 339: the chat the member made the order in, when it is this customer's and they may see it. Off: the latest chat, as before.
    const madeIn = instagramOrderFlowsEnabled() ? input.conversationId ?? null : null;
    const [conversation] = await tx.$queryRaw<{ id: string; whatsapp_config_id: string | null }[]>`
      SELECT id::text AS id, whatsapp_config_id::text AS whatsapp_config_id FROM conversations
      WHERE account_id=${ctx.accountId}::uuid AND contact_id=${input.contactId}::uuid
        AND (${madeIn}::uuid IS NULL OR (id=${madeIn}::uuid AND ${conversationVisible('conversations')}))
      -- A Messenger chat (v2.3-f) cannot take the payment link: only when there is no other.
      ORDER BY (channel='messenger'),last_message_at DESC NULLS LAST, created_at DESC LIMIT 1`;
    if (madeIn && !conversation) throw new ManualOrderError('contact_not_found', 404);

    // Read here, never taken from the browser, and only this customer's. It changes no price: nothing is charged for delivery.
    const deliverTo = input.addressId ? await contactAddressTx(tx, ctx.accountId, input.contactId, input.addressId) : null;
    if (input.addressId && !deliverTo) throw new ManualOrderError('address_not_found', 404);

    const priced = await priceOrderTx(tx, ctx.accountId, input.contactId, input.lines, now);
    if (!priced.ok) throw new ManualOrderError(priced.code, 409, priced.variantId);
    const { quote } = priced;
    // Held with no expiry: committed when the payment settles, released when the order is cancelled.
    const created = await insertPricedOrderTx(tx, {
      accountId: ctx.accountId, orderId, source: 'manual', status: 'confirmed', contactId: input.contactId,
      conversation: conversation ?? null, quote, note: input.note, now, reserveUntil: null, checkoutAttempt: null,
      eventKind: 'manual_created', actorUserId: ctx.userId, eventDetail: madeIn ? MADE_IN_CHAT : null,
      shippingAddress: deliverTo,
    });
    if (!created) return { orderId, created: false };
    await auditOrder(tx, ctx, 'order.manual_created', orderId, {
      lines: quote.lines.length, units: quote.lines.reduce((n, l) => n + l.qty, 0), total_minor: quote.totalMinor, currency: quote.currency,
      ...(deliverTo ? { address_id: input.addressId } : {}),
    });
    return { orderId, created: true };
  });
}

/** The cart priced from the database for this customer, as their own checkout would price it (online payment, no shipping or coupon). */
export async function priceOrderTx(tx: TenantTransaction, accountId: string, contactId: string, lines: CartLine[], now: Date):
  Promise<{ ok: true; quote: Quote; settings: NonNullable<Awaited<ReturnType<typeof loadPricingSettings>>> }
    | { ok: false; code: 'store_not_configured' | PricingRefusal; variantId?: string }> {
  const settings = await loadPricingSettings(tx, accountId);
  if (!settings) return { ok: false, code: 'store_not_configured' };
  const buyer = await loadBuyerPricingTx(tx, accountId, contactId, lines.map((l) => l.variantId));
  const variants = await loadVariants(tx, accountId, [...lines.map((l) => l.variantId), ...buyer.giftRules.map((g) => g.giftVariantId)]);
  const priced = priceCart({
    lines, variants, settings, shippingRates: [], coupon: null, address: null, paymentMethod: 'online',
    priceTiers: buyer.priceTiers, lineRules: buyer.lineRules, giftRules: buyer.giftRules, now,
  });
  if (!priced.ok) return { ok: false, code: priced.code, variantId: priced.variantId };
  return { ok: true, quote: priced.quote, settings };
}

/**
 * Store a priced order: the order and its lines (money frozen by the orders_priced_freeze triggers), the bundle parts,
 * the stock hold (until `reserveUntil`, or no expiry) and one order event. False when the order already exists (a replay).
 * Throws StockError when the stock cannot be held.
 */
export async function insertPricedOrderTx(tx: TenantTransaction, o: {
  accountId: string; orderId: string; source: 'manual' | 'ai'; status: 'confirmed' | 'awaiting_payment'; contactId: string;
  conversation: { id: string; whatsapp_config_id: string | null } | null; quote: Quote; note: string | null; now: Date;
  reserveUntil: Date | null; checkoutAttempt: number | null; eventKind: string; actorUserId: string | null; eventDetail?: string | null;
  shippingAddress?: StorefrontAddress | null;
}): Promise<boolean> {
  const { accountId, orderId, quote } = o;
  // What was applied: names and savings only, as checkout stores them.
  const discountDetails = quote.autoDiscounts.length
    ? JSON.stringify(quote.autoDiscounts.map((d) => ({ name: d.name, kind: d.kind, saving_minor: d.savingMinor }))) : null;
  // ON CONFLICT: a double click racing this one waits for it, then finds the order already made.
  const inserted = await tx.$executeRaw`INSERT INTO orders(id,account_id,source,contact_id,conversation_id,whatsapp_config_id,currency,subtotal_minor,
      discount_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,payment_method,cod_fee_minor,note,preorder_ship_date,
      auto_discount_minor,discount_details,reservation_expires_at,checkout_attempt,shipping_address)
    VALUES(${orderId}::uuid,${accountId}::uuid,${o.source},${o.contactId}::uuid,${o.conversation?.id ?? null}::uuid,
      ${o.conversation?.whatsapp_config_id ?? null}::uuid,${quote.currency},${quote.subtotalMinor},${quote.discountMinor},
      ${quote.shippingMinor},${quote.taxMinor},${quote.taxInclusive},${quote.totalMinor},${o.status},${o.now},'online',0,${o.note},
      ${quote.preorderShipDate}::date,${quote.autoDiscountMinor},${discountDetails}::jsonb,${o.reserveUntil}::timestamptz,COALESCE(${o.checkoutAttempt}::int, 0),
      ${o.shippingAddress ? JSON.stringify(o.shippingAddress) : null}::jsonb)
    ON CONFLICT (id) DO NOTHING`;
  if (inserted === 0) return false;
  for (const line of quote.lines) {
    const options = Object.values(line.optionValues).filter(Boolean).join(' / ');
    const name = (options ? `${line.productName} (${options})` : line.productName).slice(0, 500);
    await tx.$executeRaw`INSERT INTO order_items(account_id,order_id,retailer_id,name,quantity,unit_price_minor,currency,variant_id,
        tax_rate_bps,tax_minor,discount_minor,line_total_minor,hsn_code,sku,preorder_ship_date,is_gift)
      VALUES(${accountId}::uuid,${orderId}::uuid,${line.sku},${name},${line.qty},${line.unitPriceMinor},${quote.currency},
        ${line.variantId}::uuid,${line.taxRateBps},${line.taxMinor},${line.discountMinor},${line.lineTotalMinor},${line.hsnCode},${line.sku},
        ${line.preorderShipDate}::date,${line.gift})`;
  }
  // A bundle line keeps the parts it was sold with: a cancel or return restores these, whatever the bundle becomes later.
  await tx.$executeRaw`UPDATE order_items i SET bundle_parts=(SELECT jsonb_agg(jsonb_build_object('variant_id', b.part_variant_id::text, 'quantity', b.quantity) ORDER BY b.position, b.part_variant_id)
      FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id AND p.is_bundle
      JOIN shop_bundle_parts b ON b.account_id=v.account_id AND b.product_id=p.id WHERE v.account_id=i.account_id AND v.id=i.variant_id)
    WHERE i.account_id=${accountId}::uuid AND i.order_id=${orderId}::uuid AND i.bundle_parts IS NULL`;
  await reserveTx(tx, accountId, orderId, quote.lines.map((l) => ({ variantId: l.variantId, quantity: l.qty })), o.reserveUntil);
  await orderEventTx(tx, accountId, orderId, o.eventKind, { actorUserId: o.actorUserId, detail: o.eventDetail });
  return true;
}

// ---------------------------------------------------------------------------
// v1.5-g: the order an AI reply takes

/**
 * True when checkout would ask the cart for no extra: no required custom field and, for a cart that ships (`physical`,
 * left-d), no required delivery date or slot either (a cart of only downloads skips those two).
 */
export function extrasNotRequired(config: Awaited<ReturnType<typeof loadBuyerSettingsTx>>, now: Date, physical = false): boolean {
  try {
    checkExtras(config, null, now, { complete: true, physical });
    return true;
  } catch (error) {
    if (error instanceof StoreError) return false;
    throw error;
  }
}

/** Why an AI reply could not take the order; the reply then sends the cart link instead (no row stays). */
export type AiOrderRefusalCode = 'link_exists' | 'store_not_configured' | 'over_limit' | 'out_of_stock' | 'contact_not_found' | 'needs_checkout' | PricingRefusal;
export class AiOrderRefusal extends Error {
  constructor(readonly code: AiOrderRefusalCode) {
    super(code);
    this.name = 'AiOrderRefusal';
  }
}

/** The order id for the order an AI reply to one customer message takes: a replay finds the same order. */
export const aiOrderId = (accountId: string, inboundMessageId: string): string => seededUuid(`ai-order:${accountId}:${inboundMessageId}`);

/** The job that releases an unpaid order's hold (checkout.ts CHECKOUT_JOB_TYPES.reservationExpiry, not imported: checkout.ts is heavy). */
const RESERVATION_EXPIRY_JOB = 'commerce.reservation_expiry';

/**
 * The order an AI reply takes, in the caller's worker transaction (role owner; no member acted, so no audit row): priced
 * from the database for this customer, never from the model; at most `maxMinor` (the agent's limit); awaiting payment with
 * the store's own hold (reservation_minutes), released by the existing reservation expiry job, which also cancels its link.
 * One live AI link per chat. Every refusal throws AiOrderRefusal (or StoreError when the shop is closed or the contact is at
 * checkout's hold caps) so nothing stays. Only a cart checkout would take with no address, no shipping charge and no
 * buyer details (only downloads, and no required custom field): anything else is needs_checkout, so the customer
 * completes the normal checkout from the cart link and pays shipping there, or, for goods that ship and with the workspace
 * setting on (left-d), confirms the full total with a button first (reply-commerce.ts, ai/goods-order.ts). A replay (same customer message) returns the order already made with created false.
 */
export async function createAiOrderTx(tx: TenantTransaction, a: {
  accountId: string; conversationId: string; inboundMessageId: string; lines: CartLine[]; maxMinor: number; now: Date;
}): Promise<{ orderId: string; created: boolean }> {
  const { accountId, now } = a;
  const orderId = aiOrderId(accountId, a.inboundMessageId);
  const existing = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`;
  if (existing[0]) return { orderId, created: false };
  await assertStoreOpenTx(tx, accountId, 'shop');
  const [conversation] = await tx.$queryRaw<{ id: string; contact_id: string | null; whatsapp_config_id: string | null }[]>`
    SELECT id::text AS id, contact_id::text AS contact_id, whatsapp_config_id::text AS whatsapp_config_id FROM conversations
    WHERE account_id=${accountId}::uuid AND id=${a.conversationId}::uuid FOR UPDATE`;
  if (!conversation?.contact_id) throw new AiOrderRefusal('contact_not_found');
  // One live AI order per chat: a second order could be paid twice for one wish. A link whose order was already closed
  // (expired or cancelled, its cancel job queued) no longer counts. Also an AI order still awaiting payment without a
  // link row (its create threw, or it is between its own commit and the link insert): it still holds stock.
  const live = await tx.$queryRaw<{ id: string }[]>`SELECT l.id::text AS id FROM payment_links l
    WHERE l.account_id=${accountId}::uuid AND l.conversation_id=${a.conversationId}::uuid AND l.reference_id LIKE 'ai\_%'
      AND l.status = ANY(${[...LIVE_LINK_STATUSES]}::text[]) AND l.order_id IS DISTINCT FROM ${orderId}::uuid
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.account_id=l.account_id AND o.id=l.order_id AND o.status IN ('expired','cancelled'))
    UNION ALL
    SELECT id::text AS id FROM orders
    WHERE account_id=${accountId}::uuid AND conversation_id=${a.conversationId}::uuid AND source='ai'
      AND status='awaiting_payment' AND id <> ${orderId}::uuid
    LIMIT 1`;
  if (live[0]) throw new AiOrderRefusal('link_exists');
  const lines = normaliseCart(a.lines);
  if (!lines) throw new AiOrderRefusal('invalid_cart');
  const priced = await priceOrderTx(tx, accountId, conversation.contact_id, lines, now);
  if (!priced.ok) throw new AiOrderRefusal(priced.code);
  // checkout.ts placeOrder needs an address (and a shipping rate) for anything physical, and the required buyer details
  // for every cart: an AI order has neither, so it is only taken when checkout would need none of them.
  if (!priced.quote.digitalOnly || priced.quote.shippingMinor !== 0 || !extrasNotRequired(await loadBuyerSettingsTx(tx, accountId), now))
    throw new AiOrderRefusal('needs_checkout');
  // The cap is checked against what the customer pays: with no shipping and no extras, the total.
  if (priced.quote.totalMinor > a.maxMinor) throw new AiOrderRefusal('over_limit');
  // Checkout's per-contact hold caps (open orders, units of a variant), under the same contact lock.
  const { assertContactHoldCapsTx } = await import('./checkout');
  await assertContactHoldCapsTx(tx, accountId, conversation.contact_id,
    priced.quote.lines.filter((l) => l.trackInventory).map((l) => ({ variantId: l.variantId, quantity: l.qty })), now);
  const holdEnd = new Date(now.getTime() + priced.settings.reservation_minutes * 60_000);
  let created: boolean;
  try {
    created = await insertPricedOrderTx(tx, {
      accountId, orderId, source: 'ai', status: 'awaiting_payment', contactId: conversation.contact_id,
      conversation: { id: conversation.id, whatsapp_config_id: conversation.whatsapp_config_id }, quote: priced.quote, note: null, now,
      reserveUntil: holdEnd, checkoutAttempt: 1, eventKind: 'ai_created', actorUserId: null,
    });
  } catch (error) {
    if (error instanceof StockError) throw new AiOrderRefusal('out_of_stock');
    throw error;
  }
  if (!created) return { orderId, created: false };
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${RESERVATION_EXPIRY_JOB},${accountId}::uuid,${JSON.stringify({ orderId, attempt: 1 })}::jsonb,${`resv-exp:${orderId}:1`},
      ${new Date(holdEnd.getTime() + 60_000)}::timestamptz)
    ON CONFLICT(dedupe_key) DO NOTHING`;
  return { orderId, created: true };
}

export interface SellableVariant {
  id: string;
  product_id: string;
  /** Product name, with the option values when the variant has any. */
  name: string;
  sku: string;
  price_minor: number;
  /** null for a made-to-order (untracked) variant. */
  available: number | null;
}

/** Published, active, priced variants for the New order picker (agents and above), by product name or SKU. */
export async function listSellableVariants(ctx: TenantContext, q: string | null): Promise<{ variants: SellableVariant[]; currency: string | null }> {
  const pattern = q && q.trim() ? likePattern(q.trim().slice(0, 100)) : null;
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; product_id: string; product_name: string; option_values: Record<string, string> | null;
      sku: string; price_minor: bigint; available: number | null }[]>`
      SELECT v.id::text AS id, p.id::text AS product_id, p.name AS product_name, v.option_values, v.sku, v.price_minor,
        shop_variant_availability(v.account_id, v.id) AS available
      FROM shop_variants v JOIN shop_products p ON p.account_id=v.account_id AND p.id=v.product_id
      WHERE v.account_id=${ctx.accountId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at) AND v.archived_at IS NULL AND v.price_minor IS NOT NULL
        AND (${pattern}::text IS NULL OR p.name ILIKE ${pattern} OR v.sku ILIKE ${pattern})
      ORDER BY lower(p.name), v.position, v.sku
      LIMIT 100`;
    const [settings] = await tx.$queryRaw<{ currency: string | null }[]>`SELECT currency FROM commerce_settings WHERE account_id=${ctx.accountId}::uuid`;
    return {
      currency: settings?.currency ?? null,
      variants: rows.map((r) => {
        const options = Object.values(r.option_values ?? {}).filter(Boolean).join(' / ');
        return {
          id: r.id, product_id: r.product_id, name: options ? `${r.product_name} (${options})` : r.product_name, sku: r.sku,
          price_minor: minorFromDb(r.price_minor) ?? 0, available: r.available === null ? null : Number(r.available),
        };
      }),
    };
  });
}
