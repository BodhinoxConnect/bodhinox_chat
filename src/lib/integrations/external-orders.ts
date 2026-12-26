import type { TenantTransaction } from '@/lib/db/tenant';
import { isCurrencyCode, parseMoney } from '@/lib/commerce/money';
import { queueExternalReorderTx } from '@/lib/commerce/external-reorder';
import { dropStoreReviewRequestTx, queueStoreReviewRequestTx } from '@/lib/commerce/reviews';
import type { OrderStatus } from '@/lib/commerce/order-format';
import { emitDomainEvent } from '@/lib/events/emit';
import { storeDate as date } from './store-date';
import type { WooOrder } from './woocommerce/mapping';

/**
 * Shopify and WooCommerce orders saved as rows of `orders` (v1.2-a), behind
 * EXTERNAL_ORDERS_ENABLED.
 *
 * The webhook handlers map a verified delivery (mapShopifyOrder, mapWooOrder:
 * pure) and write it with upsertExternalOrder inside the transaction that
 * claims the delivery, so the receipt, the commerce event and the order commit
 * or roll back together.
 *
 *  - One row per (workspace, source, external id). The workspace and the store
 *    come from the resolved store, never from the body.
 *  - Deliveries arrive in any order: the status only moves up
 *    EXTERNAL_STATUS_RANK, and content is replaced only by a delivery that is
 *    not older than the stored one.
 *  - A store that changes the payment method drops the cash on delivery answer (orders_cod_confirmation_check).
 *  - The row is never priced (priced_at stays NULL) and its lines never name a
 *    Bodhinox product, so no stock, coupon, tax or receipt logic applies.
 *  - No address, email, note or store customer id is stored on the order.
 *  - A refund made in the store is recorded on the row (applyExternalRefundTx: amount_refunded_minor and refund_state),
 *    so reports subtract it. Shopify's amount comes from an authenticated fetch (shopify/refunds.ts), WooCommerce's
 *    from the refunds in its order payload. Nobody is told: no event, webhook or message.
 * Nothing here logs.
 */

export const EXTERNAL_ORDER_SOURCES = ['shopify', 'woocommerce'] as const;
export type ExternalOrderSource = (typeof EXTERNAL_ORDER_SOURCES)[number];

/**
 * True for an order that belongs to a connected store: Bodhinox never messages its buyer about it, with three exceptions:
 * the cash on delivery question of a WooCommerce store that asks it (v1.4-d, woocommerce/cod.ts), the reorder reminder
 * a workspace turned on (v1.4-j, external_reorder_after_days; see order-followup.ts) and the review request a workspace
 * turned on (backlog 335, review_store_orders_since; see commerce/review-jobs.ts).
 */
export function isExternalOrderSource(source: unknown): source is ExternalOrderSource {
  return (EXTERNAL_ORDER_SOURCES as readonly unknown[]).includes(source);
}

export function externalOrdersEnabled(): boolean {
  return process.env.EXTERNAL_ORDERS_ENABLED === 'true';
}

export const EXTERNAL_STATUS_RANK: Partial<Record<OrderStatus, number>> = {
  new: 0, awaiting_payment: 1, confirmed: 2, paid: 3, partially_shipped: 4, dispatched: 5, fulfilled: 6, cancelled: 7,
};

/** The status after a delivery: `next` when it ranks higher, else `current`. Cancelled is final. */
export function advanceStatus(current: OrderStatus, next: OrderStatus | null): OrderStatus {
  if (!next) return current;
  return (EXTERNAL_STATUS_RANK[next] ?? -1) > (EXTERNAL_STATUS_RANK[current] ?? Infinity) ? next : current;
}

export interface ExternalOrderItem {
  name: string | null;
  sku: string | null;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number | null;
}

export interface ExternalOrderInput {
  source: ExternalOrderSource;
  externalId: string;
  storeId: string;
  number: string | null;
  /** The store's own status word. */
  storeStatus: string | null;
  /** Null: this delivery says nothing about the status. */
  status: OrderStatus | null;
  /** The store says the money was received. */
  paid: boolean;
  paidAt: Date | null;
  paymentMethod: 'online' | 'cod';
  currency: string;
  subtotalMinor: number;
  totalMinor: number;
  discountMinor: number;
  shippingMinor: number;
  taxMinor: number;
  taxInclusive: boolean | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  /** When the store shipped (Shopify) or completed (WooCommerce) the whole order; null while it did not, or does not say. */
  shippedAt: Date | null;
  /** All refunds of the order so far. Null or left out: this delivery says nothing about refunds. */
  refundedMinor?: number | null;
  items: ExternalOrderItem[];
}

// ---------------------------------------------------------------------------
// Mapping (pure)

type Json = Record<string, unknown>;
const MAX_ITEMS = 500;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** Trimmed text without NUL characters (PostgreSQL refuses them), or null. */
const str = (v: unknown, max: number): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  return v.replaceAll('\0', '').trim().slice(0, max) || null;
};

/** An exact amount in minor units, or null when it cannot be read exactly. */
export function storeAmount(value: unknown, currency: string): number | null {
  const text = str(value, 40);
  if (!text || !/^\d+(\.\d*)?$/.test(text)) return null;
  // Trailing zeros past the currency's decimals ("1000.00" JPY) carry no value.
  const exact = text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
  try {
    return parseMoney(exact, currency);
  } catch {
    return null;
  }
}

const isNegative = (value: unknown) => str(value, 40)?.startsWith('-') ?? false;

const storeWord = (value: unknown): string | null => {
  const word = str(value, 41)?.toLowerCase() ?? '';
  return /^[a-z0-9_-]{1,40}$/.test(word) ? word : null;
};

/** order_items.sku accepts only these characters; another SKU is left out, so it cannot fail the delivery. */
const skuOf = (value: unknown): string | null => {
  const sku = str(value, 65) ?? '';
  return /^[A-Za-z0-9._-]{1,64}$/.test(sku) ? sku : null;
};

const quantityOf = (value: unknown): number | null => {
  const quantity = Number(value);
  return Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= 100_000 ? quantity : null;
};

const COD_GATEWAY = /cod|cash.?on.?delivery/i;

/**
 * A Shopify order webhook as an order, or why it is not saved. Shopify's
 * "fulfilled" means shipped, so it maps to dispatched, never to delivered.
 */
export function mapShopifyOrder(
  topic: string, rawBody: unknown, shop: string,
): ExternalOrderInput | { skip: 'currency' | 'total' | 'id' | 'topic' } {
  if (!topic.startsWith('orders/')) return { skip: 'topic' };
  const body = obj(rawBody);
  const id = str(body.id, 41);
  if (!id || !/^\d{1,40}$/.test(id)) return { skip: 'id' };
  const currency = str(body.currency, 10)?.toUpperCase();
  if (!isCurrencyCode(currency)) return { skip: 'currency' };
  const totalMinor = storeAmount(body.total_price, currency);
  if (totalMinor === null) return { skip: 'total' };

  const financial = storeWord(body.financial_status);
  const fulfilment = storeWord(body.fulfillment_status);
  const gateways = Array.isArray(body.payment_gateway_names) ? body.payment_gateway_names : [];
  const cod = gateways.some((g) => typeof g === 'string' && COD_GATEWAY.test(g));
  const moneyReturned = financial === 'voided' || financial === 'refunded';
  const paid = !moneyReturned && (topic === 'orders/paid' || financial === 'paid' || financial === 'partially_refunded');
  const status: OrderStatus =
    body.cancelled_at || topic === 'orders/cancelled' || moneyReturned ? 'cancelled'
      : fulfilment === 'fulfilled' || topic === 'orders/fulfilled' ? 'dispatched'
        : fulfilment === 'partial' ? 'partially_shipped'
          : paid ? 'paid'
            : cod ? 'confirmed' : 'awaiting_payment';

  const updatedAt = date(body.updated_at);
  // The last shipment that went out. A cancelled or failed one did not ship.
  const shipments = (Array.isArray(body.fulfillments) ? body.fulfillments.slice(0, MAX_ITEMS).map(obj) : [])
    .filter((f) => !['cancelled', 'error', 'failure'].includes(storeWord(f.status) ?? ''))
    .flatMap((f) => date(f.created_at)?.getTime() ?? []);
  const lines = Array.isArray(body.line_items) ? body.line_items.slice(0, MAX_ITEMS).map(obj) : [];
  return {
    source: 'shopify', externalId: id, storeId: shop,
    number: str(body.name, 64) ?? str(body.order_number, 64),
    storeStatus: financial, status, paid,
    // orders/paid is sent when the money arrives; processed_at is when the order was placed.
    paidAt: paid ? (topic === 'orders/paid' ? updatedAt : null) ?? date(body.processed_at) : null,
    paymentMethod: cod ? 'cod' : 'online',
    currency, totalMinor,
    subtotalMinor: storeAmount(body.subtotal_price, currency) ?? 0,
    discountMinor: storeAmount(body.total_discounts, currency) ?? 0,
    shippingMinor: storeAmount(obj(obj(body.total_shipping_price_set).shop_money).amount, currency) ?? 0,
    taxMinor: storeAmount(body.total_tax, currency) ?? 0,
    taxInclusive: typeof body.taxes_included === 'boolean' ? body.taxes_included : null,
    createdAt: date(body.created_at), updatedAt,
    shippedAt: status === 'dispatched' && shipments.length ? new Date(Math.max(...shipments)) : null,
    items: lines.flatMap((line): ExternalOrderItem[] => {
      const quantity = quantityOf(line.quantity);
      if (quantity === null || isNegative(line.price)) return [];
      const unitPriceMinor = storeAmount(line.price, currency) ?? 0;
      const lineTotal = unitPriceMinor * quantity - (storeAmount(line.total_discount, currency) ?? 0);
      return [{
        name: str(line.title, 500) ?? str(line.name, 500), sku: skuOf(line.sku), quantity, unitPriceMinor,
        lineTotalMinor: Number.isSafeInteger(lineTotal) && lineTotal >= 0 ? lineTotal : null,
      }];
    }),
  };
}

/**
 * The order status a WooCommerce status word stands for; null for a word we do not know (a plugin's own status).
 * A failed order is unpaid, not over: the buyer can pay it again. WooCommerce also dates cash on delivery as paid
 * when it reaches processing, before any cash is collected, so that date counts only once the order is completed.
 */
function wooStatus(order: WooOrder): OrderStatus | null {
  switch (order.status) {
    case 'pending': case 'on-hold': case 'failed': return 'awaiting_payment';
    case 'processing': return order.datePaid && order.paymentMethod !== 'cod' ? 'paid' : 'confirmed';
    case 'completed': return 'fulfilled';
    case 'cancelled': case 'refunded': return 'cancelled';
    default: return null;
  }
}

/** What the store has refunded on this order so far; null when the payload does not say, or not exactly. */
function wooRefunded(refunds: WooOrder['refunds'], currency: string): number | null {
  if (!refunds) return null;
  let sum = 0;
  for (const total of new Map(refunds.map((r) => [r.id, r.total])).values()) {
    // WooCommerce sends a refund as a negative total.
    const minor = storeAmount(total.replace(/^-/, ''), currency);
    if (minor === null) return null;
    sum += minor;
  }
  return Number.isSafeInteger(sum) ? sum : null;
}

/** A WooCommerce order as an order, or why it is not saved. Two stores can share an order id, so the key carries the store id. */
export function mapWooOrder(order: WooOrder, storeId: string): ExternalOrderInput | { skip: 'currency' | 'total' | 'draft' } {
  if (['checkout-draft', 'auto-draft', 'trash'].includes(order.status)) return { skip: 'draft' };
  const { currency } = order;
  if (!isCurrencyCode(currency)) return { skip: 'currency' };
  const totalMinor = storeAmount(order.total, currency);
  if (totalMinor === null) return { skip: 'total' };

  const status = wooStatus(order);
  const paid = (status === 'paid' || status === 'fulfilled') && order.datePaid !== null;
  const subtotal = order.lineItems.reduce((sum, line) => sum + (storeAmount(line.subtotal, currency) ?? 0), 0);
  return {
    source: 'woocommerce', externalId: `${storeId}:${order.id}`, storeId,
    number: str(order.number, 64), storeStatus: storeWord(order.status), status, paid,
    paidAt: paid ? date(order.datePaid, true) : null,
    paymentMethod: order.paymentMethod === 'cod' ? 'cod' : 'online',
    currency, totalMinor,
    subtotalMinor: Number.isSafeInteger(subtotal) ? subtotal : 0,
    discountMinor: storeAmount(order.discountTotal, currency) ?? 0,
    shippingMinor: storeAmount(order.shippingTotal, currency) ?? 0,
    taxMinor: storeAmount(order.totalTax, currency) ?? 0,
    taxInclusive: order.pricesIncludeTax,
    createdAt: date(order.dateCreated, true), updatedAt: date(order.dateModified, true),
    shippedAt: status === 'fulfilled' ? date(order.dateCompleted, true) : null,
    refundedMinor: wooRefunded(order.refunds, currency),
    items: order.lineItems.slice(0, MAX_ITEMS).flatMap((line): ExternalOrderItem[] => {
      const quantity = quantityOf(line.quantity);
      if (quantity === null || isNegative(line.subtotal)) return [];
      return [{
        name: str(line.name, 500), sku: skuOf(line.sku), quantity,
        unitPriceMinor: Math.round((storeAmount(line.subtotal, currency) ?? 0) / quantity),
        lineTotalMinor: storeAmount(line.total, currency),
      }];
    }),
  };
}

// ---------------------------------------------------------------------------
// Writing

interface WrittenOrder { id: string; status: OrderStatus; contact_id: string | null; total_minor: bigint }

async function insertItems(tx: TenantTransaction, accountId: string, orderId: string, input: ExternalOrderInput): Promise<void> {
  if (!input.items.length) return;
  const lines = JSON.stringify(input.items.map((i) => ({
    name: i.name, sku: i.sku, quantity: i.quantity, unit_price_minor: i.unitPriceMinor, line_total_minor: i.lineTotalMinor,
  })));
  await tx.$executeRaw`
    INSERT INTO order_items (account_id, order_id, name, sku, quantity, unit_price_minor, line_total_minor, currency)
    SELECT ${accountId}::uuid, ${orderId}::uuid, l.name, l.sku, l.quantity, l.unit_price_minor, l.line_total_minor, ${input.currency}
    FROM jsonb_to_recordset(${lines}::jsonb)
      AS l(name text, sku text, quantity integer, unit_price_minor bigint, line_total_minor bigint)`;
}

/**
 * Sets the order's refunded total and refund state inside the caller's worker transaction. `refundedMinor` is the
 * store's total for the whole order, never one refund, so the same refund seen twice changes nothing.
 * `monotonic`: a lower total is an older answer and is ignored (Shopify); without it the total may go down, as a
 * WooCommerce refund can be deleted. The order's status, payment fields and events are left alone.
 */
export async function applyExternalRefundTx(
  tx: TenantTransaction, accountId: string,
  input: { source: ExternalOrderSource; externalId: string; storeId: string; refundedMinor: number; full: boolean; monotonic: boolean },
): Promise<'updated' | 'unchanged' | 'order_not_saved'> {
  if (!Number.isSafeInteger(input.refundedMinor) || input.refundedMinor < 0) throw new Error('Invalid refunded amount');
  const [order] = await tx.$queryRaw<{ id: string; total: bigint; refunded: bigint; refund_state: string }[]>`
    SELECT id::text AS id, COALESCE(total_minor, subtotal_minor) AS total, amount_refunded_minor AS refunded, refund_state FROM orders
    WHERE account_id=${accountId}::uuid AND source=${input.source} AND external_id=${input.externalId} AND external_store_id=${input.storeId}
    FOR UPDATE`;
  if (!order) return 'order_not_saved';
  const cap = Number(order.total), stored = Number(order.refunded);
  const next = Math.max(0, Math.min(input.monotonic ? Math.max(stored, input.refundedMinor) : input.refundedMinor, cap));
  const state = input.monotonic && order.refund_state === 'full' ? 'full'
    : next <= 0 ? 'none'
      : input.full || next >= cap ? 'full' : 'partial';
  // No write without a change: the orders trigger would queue a scoring job for nothing.
  if (next === stored && state === order.refund_state) return 'unchanged';
  await tx.$executeRaw`
    UPDATE orders SET amount_refunded_minor=${BigInt(next)}, refund_state=${state}
    WHERE account_id=${accountId}::uuid AND id=${order.id}::uuid`;
  return 'updated';
}

/**
 * Inserts or updates the store order inside the caller's worker transaction
 * (the one that claimed the delivery). `accountId` is the resolved store's
 * workspace. A database error propagates, so the delivery rolls back and the
 * store sends it again.
 *
 * The orders triggers record order.created, order.paid, order.shipped and
 * order.delivered. They miss two cases, recorded here under the triggers' own
 * keys, so at most once: an order paid after it shipped (cash on delivery) or
 * first seen when already shipped never passes through `paid`, and an order
 * first saved as shipped or delivered never changes to that status.
 *
 * When the order first ships or completes, its reorder reminder (v1.4-j) and its review request (335) are queued in this
 * same transaction, each when on.
 */
export async function upsertExternalOrder(
  tx: TenantTransaction, accountId: string, input: ExternalOrderInput, contactId: string | null,
): Promise<{ orderId: string; created: boolean }> {
  const now = new Date();
  const notFuture = (at: Date | null) => (at && at <= now ? at : now);
  const paidAt = input.paid ? notFuture(input.paidAt) : null;

  let [row] = await tx.$queryRaw<WrittenOrder[]>`
    INSERT INTO orders (account_id, source, external_id, external_number, external_store_id, external_status, external_updated_at,
      contact_id, currency, subtotal_minor, total_minor, discount_minor, shipping_minor, tax_minor, tax_inclusive,
      payment_method, status, paid_at, amount_paid_minor, created_at)
    VALUES (${accountId}::uuid, ${input.source}, ${input.externalId}, ${input.number}, ${input.storeId}, ${input.storeStatus}, ${input.updatedAt}::timestamptz,
      ${contactId}::uuid, ${input.currency}, ${BigInt(input.subtotalMinor)}, ${BigInt(input.totalMinor)}, ${BigInt(input.discountMinor)},
      ${BigInt(input.shippingMinor)}, ${BigInt(input.taxMinor)}, ${input.taxInclusive}::boolean,
      ${input.paymentMethod}, ${input.status ?? 'new'}, ${paidAt}::timestamptz, ${BigInt(input.paid ? input.totalMinor : 0)},
      ${notFuture(input.createdAt)}::timestamptz)
    ON CONFLICT (account_id, source, external_id) DO NOTHING
    RETURNING id::text AS id, status, contact_id::text AS contact_id, total_minor`;
  const created = Boolean(row);
  let before: OrderStatus | null = null;
  let fresh = created;
  if (created) {
    await insertItems(tx, accountId, row.id, input);
  } else {
    const [stored] = await tx.$queryRaw<{ id: string; status: OrderStatus; external_updated_at: Date | null }[]>`
      SELECT id::text AS id, status, external_updated_at FROM orders
      WHERE account_id=${accountId}::uuid AND source=${input.source} AND external_id=${input.externalId} FOR UPDATE`;
    if (!stored) throw new Error('Store order disappeared during its update');
    before = stored.status;
    fresh = stored.external_updated_at === null || (input.updatedAt !== null && input.updatedAt >= stored.external_updated_at);
    if (fresh) {
      await tx.$executeRaw`
        UPDATE orders SET external_number=${input.number}, external_status=${input.storeStatus}, external_updated_at=${input.updatedAt}::timestamptz,
          currency=${input.currency}, subtotal_minor=${BigInt(input.subtotalMinor)}, total_minor=${BigInt(input.totalMinor)},
          discount_minor=${BigInt(input.discountMinor)}, shipping_minor=${BigInt(input.shippingMinor)}, tax_minor=${BigInt(input.taxMinor)},
          tax_inclusive=${input.taxInclusive}::boolean, payment_method=${input.paymentMethod},
          cod_confirmation=CASE WHEN ${input.paymentMethod}='cod' THEN cod_confirmation ELSE NULL END
        WHERE account_id=${accountId}::uuid AND id=${stored.id}::uuid`;
      await tx.$executeRaw`DELETE FROM order_items WHERE account_id=${accountId}::uuid AND order_id=${stored.id}::uuid`;
      await insertItems(tx, accountId, stored.id, input);
    }
    // Last, so the events its triggers record carry the new amounts.
    [row] = await tx.$queryRaw<WrittenOrder[]>`
      UPDATE orders SET status=${advanceStatus(stored.status, input.status)}, contact_id=COALESCE(contact_id, ${contactId}::uuid),
        paid_at=COALESCE(paid_at, ${paidAt}::timestamptz),
        amount_paid_minor=CASE WHEN ${input.paid}::boolean THEN total_minor ELSE amount_paid_minor END
      WHERE account_id=${accountId}::uuid AND id=${stored.id}::uuid
      RETURNING id::text AS id, status, contact_id::text AS contact_id, total_minor`;
  }
  if (input.refundedMinor != null && fresh) {
    await applyExternalRefundTx(tx, accountId, {
      source: input.source, externalId: input.externalId, storeId: input.storeId, refundedMinor: input.refundedMinor,
      full: input.storeStatus === 'refunded', monotonic: false,
    });
  }
  const emit = (kind: 'paid' | 'shipped' | 'delivered') => emitDomainEvent(tx, {
    accountId, type: `order.${kind}`, subject: { kind: 'order', id: row.id }, contactId: row.contact_id, dedupeKey: `order:${row.id}:${kind}`,
    data: { order_id: row.id, source: input.source, status: row.status, total_minor: Number(row.total_minor), currency: input.currency },
  });
  if (input.paid && input.status !== 'cancelled' && row.status !== 'paid') await emit('paid');
  if (created && (row.status === 'partially_shipped' || row.status === 'dispatched')) await emit('shipped');
  if (created && row.status === 'fulfilled') await emit('delivered');
  const shipped = (status: OrderStatus | null) => status === 'dispatched' || status === 'fulfilled';
  if (shipped(row.status) && !shipped(before) && row.contact_id) await queueExternalReorderTx(tx, accountId, row.id, input.createdAt);
  // The review request follows what the store says now: our own status stays "shipped" after a cancelled shipment.
  if (fresh && shipped(row.status) && input.status) {
    if (!shipped(input.status)) await dropStoreReviewRequestTx(tx, accountId, row.id);
    else if (row.contact_id) await queueStoreReviewRequestTx(tx, accountId, row.id, input.shippedAt && notFuture(input.shippedAt));
  }
  return { orderId: row.id, created };
}
