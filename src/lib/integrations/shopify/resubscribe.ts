import { appOrigin } from '@/lib/auth/csrf';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { externalOrdersEnabled } from '../external-orders';
import { registerWebhooks, SHOPIFY_REFUND_TOPIC } from './admin-api';
import { shopifyConfig } from './config';
import { loadShopifyToken } from './store';

/**
 * Subscribes stores connected before refunds/create was a topic (fix-g), once per install.
 * A database trigger puts webhook_topics_version back to 1 when an install ends or starts, so a reinstalled store is checked again.
 *
 * scheduleShopifyResubscribe runs on every worker tick (handlers.ts) and acts at most once an hour per process. It
 * queues one shopify.resubscribe job per install and UTC day while webhook_topics_version is below ours, so a store whose
 * job ran out of attempts is tried again the next day. The job registers only the topic added since (one already
 * subscribed counts as done), so a wrong APP_URL on the worker cannot subscribe the order topics twice.
 * Nothing runs while EXTERNAL_ORDERS_ENABLED is off. With it on but the Shopify key or secret missing on the worker, nothing is
 * queued and one line an hour says how many stores wait for them. No token, domain or Shopify text is logged.
 */

export const SHOPIFY_RESUBSCRIBE_JOB = 'shopify.resubscribe';
/** Raise it when the topic list grows again, to queue every store once more, and add the topic to NEW_TOPICS. */
export const SHOPIFY_WEBHOOK_TOPICS_VERSION = 2;
const NEW_TOPICS = [SHOPIFY_REFUND_TOPIC];
const SCHEDULE_INTERVAL_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let lastSchedule = Number.NEGATIVE_INFINITY;

const enabled = () => Boolean(shopifyConfig()) && externalOrdersEnabled();

/** Queues one job per store still on an older topic list; returns how many stores were queued (0 while off or not configured). */
export async function scheduleShopifyResubscribe(now: number = Date.now(), force = false): Promise<number> {
  if (!externalOrdersEnabled()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  let stores: { account_id: string; store_id: string; install: string }[];
  try {
    stores = await getWorkerPrisma().$queryRaw<{ account_id: string; store_id: string; install: string }[]>`
      SELECT account_id::text AS account_id, store_id::text AS store_id, floor(extract(epoch FROM installed_at) * 1000)::bigint::text AS install
      FROM crm_shopify_stores_for_resubscribe(${SHOPIFY_WEBHOOK_TOPICS_VERSION}::int)`;
  } catch (error) {
    // The worker started before the migration.
    if (/crm_shopify_stores_for_resubscribe|42883/.test(error instanceof Error ? error.message : '')) return 0;
    throw error;
  }
  if (!shopifyConfig()) {
    const missing = ['SHOPIFY_API_KEY', 'SHOPIFY_API_SECRET'].filter((name) => !process.env[name]?.trim());
    if (stores.length) console.warn(`[shopify] ${stores.length} connected store(s) get no refund notices: the worker is missing ${missing.join(', ')}`);
    return 0;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  for (const { account_id, store_id, install } of stores) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${SHOPIFY_RESUBSCRIBE_JOB},${account_id}::uuid,${JSON.stringify({ storeId: store_id })}::jsonb,
        ${`shopify-resub:v${SHOPIFY_WEBHOOK_TOPICS_VERSION}:${store_id}:${install}:${day}`},4)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return stores.length;
}

/** Test hook. */
export function resetShopifyResubscribeForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

/** The shopify.resubscribe job: one store. Throws, so the job retries, when Shopify refused or missed a topic. */
export async function runShopifyResubscribe(
  accountId: string, payload: Record<string, unknown>, deps: { fetchImpl?: typeof fetch } = {},
): Promise<'off' | 'skipped' | 'subscribed'> {
  if (!enabled()) return 'off';
  const { storeId } = payload;
  if (typeof storeId !== 'string' || !UUID.test(storeId)) return 'skipped';
  const worker = <T>(op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());
  const [store] = await worker((tx) => tx.$queryRaw<{ shop_domain: string; install: string }[]>`
    SELECT shop_domain, extract(epoch FROM installed_at)::text AS install FROM shopify_stores
    WHERE account_id=${accountId}::uuid AND id=${storeId}::uuid AND uninstalled_at IS NULL
      AND webhook_topics_version < ${SHOPIFY_WEBHOOK_TOPICS_VERSION}`);
  const token = store ? await loadShopifyToken(accountId) : null;
  if (!token || token.shop !== store.shop_domain) return 'skipped';
  const { failed } = await registerWebhooks({
    ...token,
    address: `${appOrigin()}/api/integrations/shopify/webhooks`, topics: NEW_TOPICS, fetchImpl: deps.fetchImpl,
  });
  if (failed.length) throw new Error('Shopify resubscribe incomplete');
  // Only the install that was subscribed: a reinstall meanwhile has none of these subscriptions. (The token says nothing: it is renewed.)
  const saved = await worker((tx) => tx.$executeRaw`
    UPDATE shopify_stores SET webhook_topics_version=${SHOPIFY_WEBHOOK_TOPICS_VERSION}
    WHERE account_id=${accountId}::uuid AND id=${storeId}::uuid AND uninstalled_at IS NULL AND extract(epoch FROM installed_at)::text=${store.install}`);
  return saved ? 'subscribed' : 'skipped';
}
