import { appOrigin } from '@/lib/auth/csrf';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { decrypt } from '@/lib/whatsapp/encryption';
import { externalOrdersEnabled } from '../external-orders';
import { registerWebhooks } from './admin-api';
import { shopifyConfig } from './config';

/**
 * Subscribes stores connected before refunds/create was a topic (fix-g), once per store.
 *
 * scheduleShopifyResubscribe runs on every worker tick (handlers.ts) and acts at most once an hour per process. It
 * queues one shopify.resubscribe job per installed store whose webhook_topics_version is below ours. The job
 * registers every topic (one already subscribed counts as done) and saves the version only when none failed.
 * Nothing runs while Shopify or EXTERNAL_ORDERS_ENABLED is off. No token, domain or Shopify text is logged.
 */

export const SHOPIFY_RESUBSCRIBE_JOB = 'shopify.resubscribe';
/** Raise it when the topic list grows again, to queue every store once more. */
export const SHOPIFY_WEBHOOK_TOPICS_VERSION = 2;
const SCHEDULE_INTERVAL_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let lastSchedule = Number.NEGATIVE_INFINITY;

const enabled = () => Boolean(shopifyConfig()) && externalOrdersEnabled();

/** Queues one job per store still on an older topic list; returns how many stores were listed (0 while off). */
export async function scheduleShopifyResubscribe(now: number = Date.now(), force = false): Promise<number> {
  if (!enabled()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  let stores: { account_id: string; store_id: string }[];
  try {
    stores = await getWorkerPrisma().$queryRaw<{ account_id: string; store_id: string }[]>`
      SELECT account_id::text AS account_id, store_id::text AS store_id
      FROM crm_shopify_stores_for_resubscribe(${SHOPIFY_WEBHOOK_TOPICS_VERSION}::int)`;
  } catch (error) {
    // The worker started before the migration.
    if (/crm_shopify_stores_for_resubscribe|42883/.test(error instanceof Error ? error.message : '')) return 0;
    throw error;
  }
  for (const { account_id, store_id } of stores) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${SHOPIFY_RESUBSCRIBE_JOB},${account_id}::uuid,${JSON.stringify({ storeId: store_id })}::jsonb,
        ${`shopify-resub:v${SHOPIFY_WEBHOOK_TOPICS_VERSION}:${store_id}`},4)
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
  const [store] = await worker((tx) => tx.$queryRaw<{ shop_domain: string; access_token_enc: string | null }[]>`
    SELECT shop_domain, access_token_enc FROM shopify_stores
    WHERE account_id=${accountId}::uuid AND id=${storeId}::uuid AND uninstalled_at IS NULL
      AND webhook_topics_version < ${SHOPIFY_WEBHOOK_TOPICS_VERSION}`);
  if (!store?.access_token_enc) return 'skipped';
  const { failed } = await registerWebhooks({
    shop: store.shop_domain, accessToken: decrypt(store.access_token_enc),
    address: `${appOrigin()}/api/integrations/shopify/webhooks`, fetchImpl: deps.fetchImpl,
  });
  if (failed.length) throw new Error('Shopify resubscribe incomplete');
  await worker((tx) => tx.$executeRaw`
    UPDATE shopify_stores SET webhook_topics_version=${SHOPIFY_WEBHOOK_TOPICS_VERSION}
    WHERE account_id=${accountId}::uuid AND id=${storeId}::uuid AND uninstalled_at IS NULL`);
  return 'subscribed';
}
