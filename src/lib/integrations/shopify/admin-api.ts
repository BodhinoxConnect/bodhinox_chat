import { externalOrdersEnabled } from '../external-orders';
import { SHOPIFY_API_VERSION } from './config';
import { isShopDomain } from './oauth';

/**
 * The few Shopify Admin API calls the integration makes. The shop domain is
 * validated (*.myshopify.com) before any request, redirects are refused and
 * nothing here logs the token or a response body.
 *
 * The mandatory GDPR topics (customers/data_request, customers/redact,
 * shop/redact) cannot be subscribed through the API: they are set once in the
 * app's configuration (Partner Dashboard / shopify.app.toml) and point at the
 * same webhooks route.
 *
 * refunds/create is subscribed only with EXTERNAL_ORDERS_ENABLED (fix-g). Its
 * webhook is a hint: the refunded amount comes from fetchOrderRefundTotal.
 */

export const SHOPIFY_EVENT_TOPICS = [
  'orders/create',
  'orders/paid',
  'orders/fulfilled',
  'orders/cancelled',
  'checkouts/create',
  'checkouts/update',
  'app/uninstalled',
] as const;
export const SHOPIFY_REFUND_TOPIC = 'refunds/create';

/** The topics a store is subscribed to now. */
export function shopifyWebhookTopics(): string[] {
  return [...SHOPIFY_EVENT_TOPICS, ...(externalOrdersEnabled() ? [SHOPIFY_REFUND_TOPIC] : [])];
}

type Fetch = typeof fetch;

async function call(shop: string, accessToken: string, path: string, init: RequestInit, fetchImpl: Fetch = fetch): Promise<Response> {
  if (!isShopDomain(shop)) throw new Error('Invalid shop domain');
  return fetchImpl(`https://${shop}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-shopify-access-token': accessToken },
    redirect: 'error',
    signal: init.signal ?? AbortSignal.timeout(15_000),
  });
}

/**
 * Subscribes the store to `topics` (shopifyWebhookTopics by default), pointed at `address`. A topic that
 * is already subscribed (422 "has already been taken") counts as done.
 * Returns the topics that could not be registered.
 */
export async function registerWebhooks(input: { shop: string; accessToken: string; address: string; topics?: readonly string[]; fetchImpl?: Fetch }): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  for (const topic of input.topics ?? shopifyWebhookTopics()) {
    try {
      const response = await call(input.shop, input.accessToken, `/admin/api/${SHOPIFY_API_VERSION}/webhooks.json`, {
        method: 'POST',
        body: JSON.stringify({ webhook: { topic, address: input.address, format: 'json' } }),
      }, input.fetchImpl);
      if (response.ok) continue;
      if (response.status === 422) {
        const text = await response.text().catch(() => '');
        if (/already been taken/i.test(text)) continue;
      }
      failed.push(topic);
    } catch {
      failed.push(topic);
    }
  }
  return { failed };
}

/**
 * What an answer says about our access. `gone`: the shop refuses this token. `closed`: the shop itself is closed, frozen or not there.
 * `unclear`: no answer, a server error, or a 403 that does not name the token. Shopify also answers 403 to a caller address that is not on
 * the app's list, and that says nothing about the token.
 */
export type AccessAnswer = 'ok' | 'gone' | 'closed' | 'unclear';

async function accessAnswer(request: Promise<Response>): Promise<AccessAnswer> {
  try {
    const response = await request;
    if (response.ok) return 'ok';
    if (response.status === 401) return 'gone';
    if (response.status === 403) return /non-expiring access tokens are no longer accepted/i.test(await response.text()) ? 'gone' : 'unclear';
    return [402, 404, 423].includes(response.status) ? 'closed' : 'unclear';
  } catch {
    return 'unclear';
  }
}

/** Uninstalls the app from the store (revokes the token). Only `ok` means that Shopify did it now. */
export const revokeAccess = (input: { shop: string; accessToken: string; fetchImpl?: Fetch }): Promise<AccessAnswer> =>
  accessAnswer(call(input.shop, input.accessToken, '/admin/api_permissions/current.json', { method: 'DELETE' }, input.fetchImpl));

/** Whether the shop still accepts this token: a read that needs no permission. */
export const tokenAccepted = (input: { shop: string; accessToken: string; fetchImpl?: Fetch }): Promise<AccessAnswer> =>
  accessAnswer(call(input.shop, input.accessToken, `/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST', body: JSON.stringify({ query: '{ shop { id } }' }), signal: AbortSignal.timeout(8_000),
  }, input.fetchImpl));

export const SHOPIFY_ORDER_REFUND_QUERY =
  'query OrderRefund($id: ID!) { order(id: $id) { id currencyCode displayFinancialStatus totalRefundedSet { shopMoney { amount currencyCode } } } }';

export type OrderRefundTotal =
  | { kind: 'ok'; amount: string; currency: string; financialStatus: string | null }
  /** Not an order this shop's token can read (another shop's, or older than the read_orders window), or no amount. */
  | { kind: 'not_found' }
  | { kind: 'denied' }
  | { kind: 'retry' };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** The order's total refunded amount so far, in the shop's currency, as Shopify itself reports it. */
export async function fetchOrderRefundTotal(input: { shop: string; accessToken: string; orderId: string; fetchImpl?: Fetch }): Promise<OrderRefundTotal> {
  if (!/^\d{1,40}$/.test(input.orderId)) throw new Error('Invalid Shopify order id');
  if (!isShopDomain(input.shop)) throw new Error('Invalid shop domain');
  let body: Json;
  try {
    const response = await call(input.shop, input.accessToken, `/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: 'POST',
      body: JSON.stringify({ query: SHOPIFY_ORDER_REFUND_QUERY, variables: { id: `gid://shopify/Order/${input.orderId}` } }),
    }, input.fetchImpl);
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    if (!response.ok) return { kind: 'retry' };
    body = obj(await response.json());
  } catch {
    return { kind: 'retry' };
  }
  const errors = Array.isArray(body.errors) ? body.errors : body.errors ? [body.errors] : [];
  if (errors.length) {
    const codes = errors.map((e) => obj(obj(e).extensions).code);
    return { kind: !codes.includes('THROTTLED') && codes.includes('ACCESS_DENIED') ? 'denied' : 'retry' };
  }
  const data = obj(body.data);
  // A reply without the field at all is not an answer.
  if (data.order === undefined) return { kind: 'retry' };
  const order = obj(data.order);
  const money = obj(obj(order.totalRefundedSet).shopMoney);
  if (typeof money.amount !== 'string' || !money.amount || money.amount.length > 40 || typeof money.currencyCode !== 'string' || !money.currencyCode)
    return { kind: 'not_found' };
  return {
    kind: 'ok', amount: money.amount, currency: money.currencyCode.toUpperCase(),
    financialStatus: typeof order.displayFinancialStatus === 'string' ? order.displayFinancialStatus : null,
  };
}
