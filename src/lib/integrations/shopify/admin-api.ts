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

/** One request and its data. `denied`: Shopify refused our access. `retry`: throttled, an error or no answer. */
async function ask(access: Access, query: string, variables: Json): Promise<{ kind: 'ok'; data: Json } | { kind: 'denied' | 'retry' }> {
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
    return { kind: !codes.includes('THROTTLED') && codes.includes('ACCESS_DENIED') ? 'denied' : 'retry' };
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
