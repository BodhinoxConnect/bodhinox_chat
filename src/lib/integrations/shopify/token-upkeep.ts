import { getWorkerPrisma } from '@/lib/db/prisma';
import { shopifyConfig, shopifyExpiringTokensEnabled } from './config';
import { loadShopifyToken } from './store';

/**
 * Looks after stores nobody asks a token for. A renewal token ends after 90 days without a renewal, so a quiet store is renewed once fewer
 * than 30 days are left, with the switch on or off. With SHOPIFY_EXPIRING_TOKENS_ENABLED the lasting tokens of stores connected before are
 * exchanged, and an exchange that was cut off is finished.
 *
 * scheduleShopifyTokenUpkeep runs on every worker tick (handlers.ts) and acts at most once an hour per process: one job per store and UTC
 * day, so a store whose job ran out of attempts is tried again the next day. The work itself is loadShopifyToken; only
 * this job starts an exchange, so one that Shopify refuses is tried once a day and not on every read.
 */

export const SHOPIFY_TOKEN_UPKEEP_JOB = 'shopify.token_upkeep';
const SCHEDULE_INTERVAL_MS = 60 * 60_000;

let lastSchedule = Number.NEGATIVE_INFINITY;

/** Queues one job per store that needs it; returns how many stores were listed. */
export async function scheduleShopifyTokenUpkeep(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  let stores: { account_id: string; store_id: string }[];
  try {
    stores = await getWorkerPrisma().$queryRaw<{ account_id: string; store_id: string }[]>`
      SELECT account_id::text AS account_id, store_id::text AS store_id FROM crm_shopify_stores_for_token_upkeep(${shopifyExpiringTokensEnabled()}::boolean)`;
  } catch (error) {
    // The worker started before the migration.
    if (/crm_shopify_stores_for_token_upkeep|42883/.test(error instanceof Error ? error.message : '')) return 0;
    throw error;
  }
  if (!shopifyConfig()) {
    if (stores.length) console.warn(`[shopify] ${stores.length} connected store(s) wait for new access: the worker needs SHOPIFY_API_KEY and SHOPIFY_API_SECRET`);
    return 0;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  for (const { account_id, store_id } of stores)
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${SHOPIFY_TOKEN_UPKEEP_JOB},${account_id}::uuid,'{}'::jsonb,${`shopify-token:${store_id}:${day}`},4)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  return stores.length;
}

/** Test hook. */
export function resetShopifyTokenUpkeepForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

/** The shopify.token_upkeep job. Throws, so the job retries, when Shopify gave no clear answer. */
export async function runShopifyTokenUpkeep(accountId: string): Promise<void> {
  await loadShopifyToken(accountId, { exchange: true });
}
