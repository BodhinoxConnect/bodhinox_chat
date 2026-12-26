import { externalOrdersEnabled } from '../external-orders';
import { SHOPIFY_API_VERSION } from './config';
import { isShopDomain } from './oauth';

/**
 * The few Shopify Admin API calls the integration makes, all GraphQL. The shop domain is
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

type Access = { shop: string; accessToken: string; fetchImpl?: Fetch };
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

async function call({ shop, accessToken, fetchImpl = fetch }: Access, query: string, variables?: Json, timeoutMs = 15_000): Promise<Response> {
  if (!isShopDomain(shop)) throw new Error('Invalid shop domain');
  return fetchImpl(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-shopify-access-token': accessToken },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** One request and its data. `denied`: Shopify refused our access. `retry`: throttled (`throttled`: surely not done), an error or no answer. */
async function ask(access: Access, query: string, variables: Json): Promise<{ kind: 'ok'; data: Json } | { kind: 'denied' | 'retry'; throttled?: boolean }> {
  let body: Json;
  try {
    const response = await call(access, query, variables);
    if (response.status === 401 || response.status === 403) return { kind: 'denied' };
    if (!response.ok) return { kind: 'retry' };
    body = obj(await response.json());
  } catch {
    return { kind: 'retry' };
  }
  const errors = Array.isArray(body.errors) ? body.errors : body.errors ? [body.errors] : [];
  if (errors.length) {
    const codes = errors.map((e) => obj(obj(e).extensions).code);
    const throttled = codes.includes('THROTTLED');
    return { kind: !throttled && codes.includes('ACCESS_DENIED') ? 'denied' : 'retry', throttled };
  }
  return { kind: 'ok', data: obj(body.data) };
}

/** For a read in a file of its own (variants-for-sale.ts). */
export { ask as askShopify };

export const SHOPIFY_WEBHOOK_LIST_QUERY =
  'query WebhookSubscriptions($uri: String!) { webhookSubscriptions(first: 250, uri: $uri, format: JSON) { nodes { topic uri } } }';
export const SHOPIFY_WEBHOOK_CREATE_MUTATION =
  'mutation WebhookSubscriptionCreate($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) '
  + '{ webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) { webhookSubscription { id } userErrors { field message } } }';

/** The GraphQL name of a topic: orders/create is ORDERS_CREATE. */
const topicEnum = (topic: string) => topic.toUpperCase().replace('/', '_');

/** The topics (GraphQL names) this app already sends from the shop to `address`, whichever API subscribed them. Null: not known. */
async function subscribedTopics(access: Access, address: string): Promise<Set<unknown> | null> {
  const answer = await ask(access, SHOPIFY_WEBHOOK_LIST_QUERY, { uri: address });
  const nodes = answer.kind === 'ok' ? obj(answer.data.webhookSubscriptions).nodes : null;
  return Array.isArray(nodes) ? new Set(nodes.map(obj).filter((node) => node.uri === address).map((node) => node.topic)) : null;
}

/**
 * Subscribes the store to `topics` (shopifyWebhookTopics by default), pointed at `address`. A topic that is already subscribed there counts
 * as done and is not subscribed again; when the subscriptions cannot be read, none is made. Returns the topics that could not be registered.
 */
export async function registerWebhooks(input: Access & { address: string; topics?: readonly string[] }): Promise<{ failed: string[] }> {
  const topics = input.topics ?? shopifyWebhookTopics();
  const before = await subscribedTopics(input, input.address);
  if (!before) return { failed: [...topics] };
  const refused: string[] = [];
  for (const topic of topics) {
    if (before.has(topicEnum(topic))) continue;
    const answer = await ask(input, SHOPIFY_WEBHOOK_CREATE_MUTATION, { topic: topicEnum(topic), webhookSubscription: { uri: input.address, format: 'JSON' } });
    const result = answer.kind === 'ok' ? obj(answer.data.webhookSubscriptionCreate) : {};
    if (!obj(result.webhookSubscription).id || !Array.isArray(result.userErrors) || result.userErrors.length) refused.push(topic);
  }
  if (!refused.length) return { failed: [] };
  // Refused because it was subscribed meanwhile, or made although its answer was lost: look again.
  const after = await subscribedTopics(input, input.address);
  return { failed: refused.filter((topic) => !after?.has(topicEnum(topic))) };
}

/**
 * What an answer says about our access. `gone`: the shop refuses this token. `closed`: the shop itself is closed, frozen or not there.
 * `unclear`: no answer, a server error, or a 403 that does not name the token. Shopify also answers 403 to a caller address that is not on
 * the app's list, and that says nothing about the token.
 */
export type AccessAnswer = 'ok' | 'gone' | 'closed' | 'unclear';

async function accessAnswer(request: Promise<Response>, done: (body: Json) => boolean = () => true): Promise<AccessAnswer> {
  try {
    const response = await request;
    if (response.ok) return done(obj(await response.json().catch(() => null))) ? 'ok' : 'unclear';
    if (response.status === 401) return 'gone';
    if (response.status === 403) return /non-expiring access tokens are no longer accepted/i.test(await response.text()) ? 'gone' : 'unclear';
    return [402, 404, 423].includes(response.status) ? 'closed' : 'unclear';
  } catch {
    return 'unclear';
  }
}

export const SHOPIFY_UNINSTALL_MUTATION = 'mutation AppUninstall { appUninstall { userErrors { field message } } }';

/** Uninstalls the app from the store (revokes the token). Only `ok` means that Shopify did it now. */
export const revokeAccess = (input: Access): Promise<AccessAnswer> =>
  accessAnswer(call(input, SHOPIFY_UNINSTALL_MUTATION), (body) => {
    const { userErrors } = obj(obj(body.data).appUninstall);
    return !body.errors && Array.isArray(userErrors) && !userErrors.length;
  });

/** Whether the shop still accepts this token: a read that needs no permission. */
export const tokenAccepted = (input: Access): Promise<AccessAnswer> => accessAnswer(call(input, '{ shop { id } }', undefined, 8_000));

export const SHOPIFY_ORDER_REFUND_QUERY =
  'query OrderRefund($id: ID!) { order(id: $id) { id currencyCode displayFinancialStatus totalRefundedSet { shopMoney { amount currencyCode } } } }';

export type OrderRefundTotal =
  | { kind: 'ok'; amount: string; currency: string; financialStatus: string | null }
  /** Not an order this shop's token can read (another shop's, or older than the read_orders window), or no amount. */
  | { kind: 'not_found' }
  | { kind: 'denied' }
  | { kind: 'retry' };

/** The order's total refunded amount so far, in the shop's currency, as Shopify itself reports it. */
export async function fetchOrderRefundTotal(input: Access & { orderId: string }): Promise<OrderRefundTotal> {
  if (!/^\d{1,40}$/.test(input.orderId)) throw new Error('Invalid Shopify order id');
  if (!isShopDomain(input.shop)) throw new Error('Invalid shop domain');
  const answer = await ask(input, SHOPIFY_ORDER_REFUND_QUERY, { id: `gid://shopify/Order/${input.orderId}` });
  if (answer.kind !== 'ok') return { kind: answer.kind };
  const { data } = answer;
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

export const SHOPIFY_ORDER_STATE_QUERY =
  'query OrderCancelState($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id cancelledAt displayFinancialStatus displayFulfillmentStatus '
  + 'unpaid capturable edited subtotalLineItemsQuantity currentSubtotalLineItemsQuantity totalReceivedSet { shopMoney { amount } } transactions(first: 20) { manualPaymentGateway } } } }';
/** The number asked for above. That many may be a cut list, and the rest is not known. */
const MAX_TRANSACTIONS = 20;

export interface StoreOrderState {
  cancelled: boolean;
  /** Surely no money: nothing received, nothing held on a card, and a payment status that says so. Anything unknown is not unpaid. */
  unpaid: boolean;
  /** Surely nothing shipped, being packed or handed to a fulfilment service. */
  unshipped: boolean;
  /** Surely never edited in the store and nothing taken off it (a removed item counts as a refund there), so its lines are the ones of the webhook. */
  unedited: boolean;
  /** A payment status of an order that stands: paid, held or still to be paid. Not refunded, voided, expired or unknown. */
  valid: boolean;
  /**
   * Not paid yet, and an online payment may be under way: Shopify's PENDING also means that a provider "needs time to complete the
   * payment". False only when payments are listed and each is a manual one (cash on delivery, bank transfer). The documents do not say
   * that a payment under way is always listed, so an empty list does not count.
   */
  paymentUnderway: boolean;
}

const orderGid = (id: string) => {
  if (!/^\d{1,40}$/.test(id)) throw new Error('Invalid Shopify order id');
  return `gid://shopify/Order/${id}`;
};

/** How each order stands in the store now, in the order of `orderIds`; null for one this shop's token cannot read. */
export async function fetchOrderStates(input: Access & { orderIds: string[] }): Promise<{ kind: 'ok'; orders: (StoreOrderState | null)[] } | { kind: 'denied' | 'retry' }> {
  const ids = input.orderIds.map(orderGid);
  const answer = await ask(input, SHOPIFY_ORDER_STATE_QUERY, { ids });
  if (answer.kind !== 'ok') return { kind: answer.kind };
  const { nodes } = answer.data;
  if (!Array.isArray(nodes) || nodes.length !== ids.length) return { kind: 'retry' };
  return {
    kind: 'ok',
    orders: nodes.map(obj).map((order, i) => {
      // A reply without the field is not an answer about the order.
      if (order.id !== ids[i] || order.cancelledAt === undefined) return null;
      const received = obj(obj(order.totalReceivedSet).shopMoney).amount;
      const { transactions, displayFinancialStatus: payment } = order;
      const paid = payment === 'PAID' || payment === 'PARTIALLY_PAID' || payment === 'AUTHORIZED';
      const manual = Array.isArray(transactions) && transactions.length > 0 && transactions.length < MAX_TRANSACTIONS
        && transactions.every((t) => obj(t).manualPaymentGateway === true);
      return {
        cancelled: order.cancelledAt !== null,
        unpaid: order.unpaid === true && order.capturable === false && typeof received === 'string' && received !== '' && Number(received) === 0
          && (payment === 'PENDING' || payment === 'EXPIRED'),
        unshipped: order.displayFulfillmentStatus === 'UNFULFILLED' || order.displayFulfillmentStatus === 'OPEN',
        unedited: order.edited === false && typeof order.subtotalLineItemsQuantity === 'number'
          && order.currentSubtotalLineItemsQuantity === order.subtotalLineItemsQuantity,
        valid: paid || payment === 'PENDING',
        paymentUnderway: !paid && !manual,
      };
    }),
  };
}

export const SHOPIFY_ORDER_CANCEL_MUTATION =
  'mutation OrderCancel($orderId: ID!, $notifyCustomer: Boolean, $refundMethod: OrderCancelRefundMethodInput!, $restock: Boolean!, $reason: OrderCancelReason!, $staffNote: String) '
  + '{ orderCancel(orderId: $orderId, notifyCustomer: $notifyCustomer, refundMethod: $refundMethod, restock: $restock, reason: $reason, staffNote: $staffNote) '
  + '{ job { id } orderCancelUserErrors { code } } }';

/**
 * Asks Shopify to cancel the order. Shopify does it in the background, so `accepted` is not yet "cancelled" (fetchOrderStates says that).
 * `refused` and `denied`: surely not done. `busy`: throttled, surely not done. `unclear`: it may have been done. Never asks for a refund.
 */
export async function cancelShopifyOrder(input: Access & { orderId: string; notifyCustomer: boolean }): Promise<'accepted' | 'refused' | 'denied' | 'busy' | 'unclear'> {
  const answer = await ask(input, SHOPIFY_ORDER_CANCEL_MUTATION, {
    orderId: orderGid(input.orderId), notifyCustomer: input.notifyCustomer, refundMethod: { originalPaymentMethodsRefund: false },
    restock: true, reason: 'OTHER', staffNote: 'Possible duplicate order, cancelled by a team member in Bodhinox',
  });
  if (answer.kind !== 'ok') return answer.kind === 'denied' ? 'denied' : answer.throttled ? 'busy' : 'unclear';
  const result = obj(answer.data.orderCancel);
  const errors = result.orderCancelUserErrors;
  if (!Array.isArray(errors)) return 'unclear';
  if (errors.length) return errors.some((e) => obj(e).code === 'INTERNAL_ERROR') ? 'unclear' : 'refused';
  return obj(result.job).id ? 'accepted' : 'unclear';
}
