import { randomUUID } from 'node:crypto';
import { DUPLICATE_WINDOW_HOURS, duplicateOrdersEnabled, loadPossibleDuplicates, type EarlierOrder } from '@/lib/commerce/order-duplicates';
import type { StaffContext } from '@/lib/commerce/order-lifecycle';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnceOrUncertain, NotDispatchedError, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { externalOrdersEnabled } from '../external-orders';
import { cancelShopifyOrder, fetchOrderStates, type StoreOrderState } from './admin-api';
import { allowsOrderCancel, shopifyOrderCancelEnabled } from './config';
import { loadShopifyToken } from './store';

/**
 * Cancelling a Shopify order that is marked as a possible duplicate (B02 329 c, SHOPIFY_ORDER_CANCEL_ENABLED).
 *
 * Only an admin of the shop area does it, in the request of the click; no job, rule or flow ever cancels. Only an order on which nobody
 * paid or was charged anything, so no refund can start: checked here, and in Shopify right before the cancel, together with the earlier
 * order, which must still stand: open, unshipped, neither refunded nor voided, and with no cancel of its own under way.
 *
 * The request is recorded first (order event, audit log, check job, one transaction) and goes out once (dispatchOnce). Shopify cancels in
 * the background, so nothing here changes the order: its orders/cancelled webhook does. Until the outcome is known the order takes no
 * second request. The outcome comes from the shopify.cancel_check job, which only reads cancelledAt and never cancels.
 *
 * Ids and codes only in events, the audit log and logs.
 */

export const SHOPIFY_CANCEL_CHECK_JOB = 'shopify.cancel_check';
/** The request itself ends well within this time (two calls of 15 seconds). */
const FIRST_CHECK_MINUTES = 2;
const CHECK_ATTEMPTS = 6;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why an order was not cancelled. Each is also the detail of its shopify_cancel_refused event, once the request was recorded. */
export type ShopifyCancelRefusal =
  | 'cancel_pending' | 'not_duplicate' | 'not_connected' | 'no_permission' | 'already_cancelled' | 'already_shipped' | 'already_paid'
  | 'order_not_found' | 'store_refused' | 'shopify_unreachable'
  // Another cancel among these duplicates is not finished; one of the two was edited in Shopify; an online payment may be under way; a line
  // without a SKU, so sizes may differ; a later duplicate was cancelled because this order stays.
  | 'other_cancel_pending' | 'kept' | 'edited' | 'payment_pending' | 'no_sku';

export class ShopifyCancelError extends Error {
  constructor(readonly code: ShopifyCancelRefusal | 'not_found', readonly status: 404 | 409 | 502) {
    super(code);
    this.name = 'ShopifyCancelError';
  }
}
const refusal = (code: ShopifyCancelRefusal) => new ShopifyCancelError(code, code === 'shopify_unreachable' ? 502 : 409);

/** Thrown before the cancel left, or when Shopify clearly did not take it. */
class CancelRefused extends NotDispatchedError {
  constructor(readonly code: ShopifyCancelRefusal) { super(code); }
}

/** The cancel button belongs to the duplicate mark on a saved store order. */
export const orderCancelOn = (): boolean => shopifyOrderCancelEnabled() && duplicateOrdersEnabled() && externalOrdersEnabled();

export interface CancelOrderRow {
  id: string; source: string; status: string; external_id: string | null; external_store_id: string | null; external_status: string | null;
  paid_at: Date | null; amount_paid_minor: bigint; amount_refunded_minor: bigint; refund_state: string;
}

/** Our copy says that nothing was paid, held or shipped. Shopify is asked again before the cancel. */
const looksOpenAndUnpaid = (o: CancelOrderRow): boolean => ['new', 'awaiting_payment', 'confirmed'].includes(o.status)
  && [null, 'pending', 'expired'].includes(o.external_status) && o.paid_at === null && Number(o.amount_paid_minor) === 0
  && Number(o.amount_refunded_minor) === 0 && o.refund_state === 'none';

/**
 * Which of these orders have a cancel that counts, by order id. `open`: asked, and the outcome is not known yet. After a day it no longer
 * counts: its check job must have died, and a new request reads Shopify first anyway. `done`: Shopify cancelled it; its webhook may be on the way.
 */
async function cancelsOf(tx: TenantTransaction, accountId: string, orderIds: string[]): Promise<Map<string, { requestId: string; state: 'open' | 'done' }>> {
  const rows = await tx.$queryRaw<{ order_id: string; id: string; kind: string; recent: boolean }[]>`
    SELECT DISTINCT ON (order_id) order_id::text AS order_id, id::text AS id, kind, created_at > now() - interval '1 day' AS recent FROM order_events
    WHERE account_id=${accountId}::uuid AND order_id = ANY(${orderIds}::uuid[]) AND kind LIKE 'shopify\\_cancel\\_%' ORDER BY order_id, created_at DESC, id DESC`;
  return new Map(rows.flatMap((row) => {
    const state = row.kind === 'shopify_cancel_done' ? 'done' as const : row.kind === 'shopify_cancel_requested' && row.recent ? 'open' as const : null;
    return state ? [[row.order_id, { requestId: row.id, state }] as const] : [];
  }));
}

/** The id of the order's cancel request whose outcome is not known yet, or null. */
async function openRequest(tx: TenantTransaction, accountId: string, orderId: string): Promise<string | null> {
  const last = (await cancelsOf(tx, accountId, [orderId])).get(orderId);
  return last?.state === 'open' ? last.requestId : null;
}

/**
 * Whether a later order was cancelled, or is being cancelled, because this one stays: each request saved that order's id. `kept` also when
 * the outcome is not known. A refusal closes only its own request: an older one may have cancelled the order without telling us. "Not done"
 * is read from Shopify, so it closes all before it.
 */
async function staysForAnother(tx: TenantTransaction, accountId: string, orderId: string): Promise<'open' | 'kept' | null> {
  const requests = await tx.$queryRaw<{ order_id: string; id: string; created_at: Date }[]>`
    SELECT order_id::text AS order_id, id::text AS id, created_at FROM (
      SELECT ev.order_id, ev.id, ev.kind, ev.created_at, lead(ev.kind) OVER w AS next,
        max(ev.created_at) FILTER (WHERE ev.kind='shopify_cancel_not_done') OVER (PARTITION BY ev.order_id) AS not_done_at
      FROM orders o JOIN orders l ON l.account_id=o.account_id AND l.contact_id=o.contact_id AND l.source=o.source
        AND l.external_store_id=o.external_store_id AND l.id<>o.id
        AND l.created_at BETWEEN o.created_at AND o.created_at + make_interval(hours => ${DUPLICATE_WINDOW_HOURS}::int)
      JOIN order_events ev ON ev.account_id=l.account_id AND ev.order_id=l.id AND ev.kind LIKE 'shopify\\_cancel\\_%'
      WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid
      WINDOW w AS (PARTITION BY ev.order_id ORDER BY ev.created_at, ev.id)) e
    WHERE kind='shopify_cancel_requested' AND next IS DISTINCT FROM 'shopify_cancel_refused' AND (not_done_at IS NULL OR created_at > not_done_at)`;
  if (!requests.length) return null;
  // The audit row is written with its request; an hour is far more than a request waits for the lock.
  const since = new Date(Math.min(...requests.map((r) => r.created_at.getTime())) - 3_600_000);
  const kept = await tx.$queryRaw<{ id: string }[]>`
    SELECT resource_id AS id FROM audit_logs WHERE account_id=${accountId}::uuid AND created_at >= ${since}
      AND action='order.shopify_cancel_requested' AND resource_id = ANY(${requests.map((r) => r.order_id)}::text[])
      AND metadata->>'request_id' = ANY(${requests.map((r) => r.id)}::text[]) AND metadata->>'kept_order_id'=${orderId}`;
  if (!kept.length) return null;
  return [...(await cancelsOf(tx, accountId, kept.map((k) => k.id))).values()].some((c) => c.state === 'open') ? 'open' : 'kept';
}

async function storeAllows(tx: TenantTransaction, accountId: string, shop: string | null): Promise<'ok' | 'not_connected' | 'no_permission'> {
  const [store] = await tx.$queryRaw<{ scopes: string }[]>`
    SELECT scopes FROM shopify_stores
    WHERE account_id=${accountId}::uuid AND shop_domain=${shop} AND uninstalled_at IS NULL AND reconnect_required_at IS NULL`;
  return !store ? 'not_connected' : allowsOrderCancel(store.scopes) ? 'ok' : 'no_permission';
}

/** What the order page offers: the button for an admin, the note that a request is on its way for everybody, or nothing. */
export async function shopifyCancelState(
  tx: TenantTransaction, ctx: { accountId: string; role?: AccountRole }, order: CancelOrderRow, earlier: EarlierOrder | null | undefined,
): Promise<'available' | 'requested' | null> {
  if (!orderCancelOn() || order.source !== 'shopify' || order.status === 'cancelled') return null;
  // Also when Shopify said it is done: only its webhook changes the order here.
  if ((await cancelsOf(tx, ctx.accountId, [order.id])).size) return 'requested';
  if (!earlier || earlier.names_only || !ctx.role || !hasMinRole(ctx.role, 'admin') || !looksOpenAndUnpaid(order)) return null;
  return (await storeAllows(tx, ctx.accountId, order.external_store_id)) === 'ok' ? 'available' : null;
}

/**
 * Every check that needs only our own data. With `lockEarlier` (the earlier order a first check found) both orders are locked, in id order,
 * so two cancels among the same duplicates wait for each other: each sees the request of the other.
 */
async function checkOrder(tx: TenantTransaction, accountId: string, orderId: string, lockEarlier?: string): Promise<{ shop: string; externalId: string; earlier: { id: string; externalId: string } }> {
  if (lockEarlier) await tx.$queryRaw`SELECT 1 FROM orders WHERE account_id=${accountId}::uuid AND id = ANY(${[orderId, lockEarlier]}::uuid[]) ORDER BY id FOR UPDATE`;
  const [order] = await tx.$queryRaw<CancelOrderRow[]>`
    SELECT id::text AS id, source, status, external_id, external_store_id, external_status, paid_at, amount_paid_minor, amount_refunded_minor, refund_state
    FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid AND source='shopify'`;
  if (!order?.external_id || !order.external_store_id) throw new ShopifyCancelError('not_found', 404);
  if (order.status === 'cancelled') throw refusal('already_cancelled');
  const own = (await cancelsOf(tx, accountId, [orderId])).get(orderId);
  if (own) throw refusal(own.state === 'done' ? 'already_cancelled' : 'cancel_pending');
  if (['partially_shipped', 'dispatched', 'fulfilled'].includes(order.status)) throw refusal('already_shipped');
  if (!looksOpenAndUnpaid(order)) throw refusal('already_paid');
  const earlier = (await loadPossibleDuplicates(tx, accountId, [orderId])).get(orderId);
  if (!earlier?.external_id || (lockEarlier && earlier.id !== lockEarlier)) throw refusal('not_duplicate');
  if (earlier.names_only) throw refusal('no_sku');
  const other = (await cancelsOf(tx, accountId, [earlier.id])).get(earlier.id);
  if (other) throw refusal(other.state === 'done' ? 'not_duplicate' : 'other_cancel_pending');
  const stays = await staysForAnother(tx, accountId, orderId);
  if (stays) throw refusal(stays === 'open' ? 'other_cancel_pending' : 'kept');
  const allowed = await storeAllows(tx, accountId, order.external_store_id);
  if (allowed !== 'ok') throw refusal(allowed);
  return { shop: order.external_store_id, externalId: order.external_id, earlier: { id: earlier.id, externalId: earlier.external_id } };
}

/** What the store itself says against the cancel, or null. */
function refusedByState(order: StoreOrderState | null, earlier: StoreOrderState | null): ShopifyCancelRefusal | null {
  if (!order) return 'order_not_found';
  if (order.cancelled) return 'already_cancelled';
  if (!order.unshipped) return 'already_shipped';
  if (!order.unpaid) return 'already_paid';
  // The other order no longer stands, or is handled already: this one may be the one to keep.
  if (!earlier || earlier.cancelled || !earlier.unshipped || !earlier.valid) return 'not_duplicate';
  if (!order.unedited || !earlier.unedited) return 'edited';
  // Of the earlier one too: when its payment fails, this order is the only one left.
  return order.paymentUnderway || earlier.paymentUnderway ? 'payment_pending' : null;
}

const system = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());
const intentKey = (orderId: string, requestId: string) => `shopify-cancel:${orderId}:${requestId}`;

/** Writes how a request ended, once. */
const settle = (accountId: string, orderId: string, requestId: string, kind: 'refused' | 'done' | 'not_done' | 'unclear', detail: string | null = null) =>
  system(accountId, async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM orders WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid FOR UPDATE`;
    if ((await openRequest(tx, accountId, orderId)) !== requestId) return;
    // clock_timestamp(): now() is when the transaction began, before it waited for the lock, and the newest event decides.
    await tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,detail,actor,created_at)
      VALUES(${accountId}::uuid,${orderId}::uuid,${`shopify_cancel_${kind}`},${detail},'system',clock_timestamp())`;
    // Shopify's own answer settles an unclear send. Without one it stays open on the "needs review" list.
    if (kind === 'done' || kind === 'not_done') await tx.$executeRaw`
      UPDATE outbound_intents SET status=${kind === 'done' ? 'accepted' : 'failed'}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${intentKey(orderId, requestId)}`} AND status IN ('unknown','dispatching')`;
  });

/**
 * Asks Shopify to cancel the order, for the signed-in admin. `requested`: Shopify took the request. `unclear`: no clear answer; the check
 * job finds out. Throws ShopifyCancelError when it was not cancelled.
 */
export async function requestShopifyCancel(
  ctx: StaffContext, orderId: string, input: { notifyCustomer: boolean }, deps: { fetchImpl?: typeof fetch } = {},
): Promise<'requested' | 'unclear'> {
  if (!orderCancelOn() || !UUID.test(orderId)) throw new ShopifyCancelError('not_found', 404);
  const { accountId } = ctx;
  if (!ctx.role || !hasMinRole(ctx.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
  const staff = <T>(op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, userId: ctx.userId, role: ctx.role }, op, getWorkerPrisma());

  const { shop, earlier } = await staff((tx) => checkOrder(tx, accountId, orderId));
  const token = await loadShopifyToken(accountId, { fetchImpl: deps.fetchImpl }).catch(() => { throw refusal('shopify_unreachable'); });
  if (!token || token.shop !== shop) throw refusal('not_connected');

  const requestId = randomUUID();
  const order = await staff(async (tx) => {
    const checked = await checkOrder(tx, accountId, orderId, earlier.id);
    if (checked.shop !== shop) throw refusal('not_connected');
    await tx.$executeRaw`INSERT INTO order_events(id,account_id,order_id,kind,detail,actor,actor_user_id,created_at)
      VALUES(${requestId}::uuid,${accountId}::uuid,${orderId}::uuid,'shopify_cancel_requested',${input.notifyCustomer ? 'with_email' : null},'staff',${ctx.userId}::uuid,clock_timestamp())`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,${ctx.userId}::uuid,'order.shopify_cancel_requested',${orderId},${JSON.stringify({ customer_email: input.notifyCustomer, request_id: requestId, kept_order_id: checked.earlier.id })}::jsonb)`;
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
      VALUES(${SHOPIFY_CANCEL_CHECK_JOB},${accountId}::uuid,${JSON.stringify({ orderId, requestId })}::jsonb,${`shopify-cancel-check:${requestId}`},
        now() + make_interval(mins => ${FIRST_CHECK_MINUTES}::int),${CHECK_ATTEMPTS})`;
    return checked;
  });

  const access = { ...token, fetchImpl: deps.fetchImpl };
  try {
    await dispatchOnceOrUncertain(accountId, intentKey(orderId, requestId), async () => {
      const now = await fetchOrderStates({ ...access, orderIds: [order.externalId, order.earlier.externalId] });
      if (now.kind !== 'ok') throw new CancelRefused(now.kind === 'denied' ? 'no_permission' : 'shopify_unreachable');
      const against = refusedByState(now.orders[0], now.orders[1]);
      if (against) throw new CancelRefused(against);
      const answer = await cancelShopifyOrder({ ...access, orderId: order.externalId, notifyCustomer: input.notifyCustomer });
      if (answer === 'unclear') throw new Error('Shopify gave no clear answer');
      if (answer !== 'accepted') throw new CancelRefused(answer === 'denied' ? 'no_permission' : answer === 'busy' ? 'shopify_unreachable' : 'store_refused');
      return {};
    });
    return 'requested';
  } catch (error) {
    if (error instanceof UncertainDispatchError) return 'unclear';
    if (!(error instanceof CancelRefused)) throw error;
    // Not recorded: the check job settles it.
    await settle(accountId, orderId, requestId, 'refused', error.code).catch(() => console.error('[shopify] cancel refusal not recorded', { orderId }));
    throw refusal(error.code);
  }
}

/**
 * The shopify.cancel_check job: reads whether Shopify cancelled the order and writes it in the order's history. Reads only, so it runs
 * with the switch off too. "Not cancelled" counts only on the last try, about an hour and a half after the request: Shopify works in the background.
 */
export async function runShopifyCancelCheck(
  accountId: string, payload: Record<string, unknown>, meta: { attempts: number; maxAttempts: number }, deps: { fetchImpl?: typeof fetch } = {},
): Promise<'skipped' | 'done' | 'not_done' | 'unclear'> {
  const { orderId, requestId } = payload;
  if (typeof orderId !== 'string' || !UUID.test(orderId) || typeof requestId !== 'string' || !UUID.test(requestId)) return 'skipped';
  const order = await system(accountId, async (tx) => (await openRequest(tx, accountId, orderId)) !== requestId ? null
    : (await tx.$queryRaw<{ external_id: string; shop: string }[]>`SELECT external_id, external_store_id AS shop FROM orders
        WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid AND source='shopify'`)[0] ?? null);
  if (!order) return 'skipped';
  const end = async (kind: 'done' | 'not_done' | 'unclear') => {
    await settle(accountId, orderId, requestId, kind);
    return kind;
  };
  const last = meta.attempts >= meta.maxAttempts;
  let state: StoreOrderState | null = null;
  try {
    const token = await loadShopifyToken(accountId, { fetchImpl: deps.fetchImpl });
    // Disconnected since: nobody can ask Shopify any more.
    if (!token || token.shop !== order.shop) return await end('unclear');
    const answer = await fetchOrderStates({ ...token, fetchImpl: deps.fetchImpl, orderIds: [order.external_id] });
    if (answer.kind === 'ok') state = answer.orders[0];
  } catch (error) {
    if (!last) throw error;
  }
  if (state?.cancelled) return end('done');
  if (!last) throw new Error('Shopify has not cancelled the order yet');
  return end(state ? 'not_done' : 'unclear');
}
