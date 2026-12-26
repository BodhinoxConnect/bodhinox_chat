/**
 * Starts the runs of the product sync (backlog 333). scheduleProductSyncs runs on every worker tick (handlers.ts) and acts at most once a
 * minute per process. Nothing is read or started while PRODUCT_SYNC_ENABLED is off; dead runs are ended all the same.
 *
 * Each due sync gets its run, the job and its next time in one transaction that holds the sync's row, and a workspace has at most one
 * unfinished run (an index on shop_platform_imports, shared with imports by hand). So two workers start one run, and a crash starts none
 * or all of it. A run whose job is gone is ended as failed; otherwise it would block imports by hand for good.
 */
import { localParts } from '@/lib/appointments/time';
import { workspaceTimezone } from '@/lib/analytics/range';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { defaultMaxAttempts } from '@/lib/jobs/retry';
import { finish, PLATFORM_IMPORT_JOB, SYNC_SOURCE } from './platform-import-job';
import { productSyncEnabled } from './product-sync';

const SCHEDULE_INTERVAL_MS = 60_000;
const HOUR_MS = 3_600_000;
let lastSchedule = Number.NEGATIVE_INFINITY;

/** Test hook. */
export function resetProductSyncScheduleForTests(): void { lastSchedule = Number.NEGATIVE_INFINITY; }

/**
 * Everything is read once a night, between 01:00 and 05:00 workspace time; also when that was missed for a day and a half. Each sync
 * has its own first hour (from its id), so the stores do not all start at 01:00.
 */
export function fullRunDue(lastFull: Date | null, now: Date, timeZone: string, syncId: string): boolean {
  if (!lastFull) return true;
  const age = now.getTime() - lastFull.getTime();
  const hour = Number(localParts(now, timeZone).hhmm.slice(0, 2));
  const from = 1 + (parseInt(syncId.slice(0, 8), 16) % 4);
  return age > 36 * HOUR_MS || (age > 12 * HOUR_MS && hour >= from && hour < 5);
}

/** Ends dead runs and starts the due ones; returns how many started. */
export async function scheduleProductSyncs(now: number = Date.now(), force = false): Promise<number> {
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  const db = getWorkerPrisma();
  let started = 0;
  // One workspace's trouble must not hold up the others.
  const each = async (work: () => Promise<unknown>) => {
    try { await work(); } catch (error) { console.error('[product-sync] a store was not scheduled', { name: (error as Error)?.name }); }
  };
  for (const { account_id, run_id } of await db.$queryRaw<{ account_id: string; run_id: string }[]>`
    SELECT account_id::text AS account_id, run_id::text AS run_id FROM product_sync_stale_runs()`)
    await each(() => finish(account_id, run_id, 'failed', 'import_failed'));
  if (!productSyncEnabled()) return 0;
  for (const { account_id, sync_id } of await db.$queryRaw<{ account_id: string; sync_id: string }[]>`
    SELECT account_id::text AS account_id, sync_id::text AS sync_id FROM product_syncs_due()`)
    await each(async () => { if (await startRun(account_id, sync_id, new Date(now))) started++; });
  return started;
}

async function startRun(accountId: string, syncId: string, now: Date): Promise<boolean> {
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [sync] = await tx.$queryRaw<{ turned_on_by: string; platform: string; url: string; unread: boolean; last_full_at: Date | null }[]>`
      SELECT y.turned_on_by::text AS turned_on_by, CASE WHEN y.woo_store_id IS NULL THEN 'shopify' ELSE 'woocommerce' END AS platform,
        COALESCE(s.shop_domain, w.store_url) AS url, y.changes_read_until IS NULL AS unread, y.last_full_at
      FROM shop_product_sync y
      LEFT JOIN shopify_stores s ON s.account_id=y.account_id AND s.id=y.shopify_store_id
      LEFT JOIN woocommerce_stores w ON w.account_id=y.account_id AND w.id=y.woo_store_id
      WHERE y.account_id=${accountId}::uuid AND y.id=${syncId}::uuid AND y.status='on' AND y.next_run_at <= now()
      FOR UPDATE OF y SKIP LOCKED`;
    if (!sync?.url) return false;
    const full = sync.unread || fullRunDue(sync.last_full_at, now, await workspaceTimezone(tx, accountId), syncId);
    // The release before this feature compares the address with the connected shop. `sync:` makes it end such a run instead of reading it
    // as an import by hand, which would replace names and texts; platform-import-job.ts takes it off again. WooCommerce needs none: there
    // the run has no key of its own.
    const source = sync.platform === 'shopify' ? `${SYNC_SOURCE}${sync.url}` : sync.url;
    // A quarter of an hour is read twice: clocks differ, and a store's search can lag behind a change.
    const [run] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO shop_platform_imports(account_id, requested_by, platform, source_url, trigger, sync_id, since)
      SELECT account_id, turned_on_by, ${sync.platform}, ${source}, 'automatic', id, CASE WHEN ${full} THEN NULL ELSE changes_read_until - interval '15 minutes' END
      FROM shop_product_sync WHERE account_id=${accountId}::uuid AND id=${syncId}::uuid
      ON CONFLICT (account_id) WHERE status IN ('queued','running') DO NOTHING RETURNING id::text AS id`;
    if (!run) {
      // An import by hand or another store of this workspace is being read: soon again.
      await tx.$executeRaw`UPDATE shop_product_sync SET next_run_at=now() + interval '5 minutes' WHERE account_id=${accountId}::uuid AND id=${syncId}::uuid`;
      return false;
    }
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${PLATFORM_IMPORT_JOB},${accountId}::uuid,${JSON.stringify({ importId: run.id })}::jsonb,${`${PLATFORM_IMPORT_JOB}:${run.id}`},${defaultMaxAttempts(PLATFORM_IMPORT_JOB)})`;
    // Every store has its own second of the hour, so stores turned on or held up together do not run together.
    await tx.$executeRaw`UPDATE shop_product_sync SET next_run_at=date_trunc('hour', now()) + interval '1 hour'
        + make_interval(secs => mod(hashtext(id::text)::bigint + 2147483648, 3600)::int)
      WHERE account_id=${accountId}::uuid AND id=${syncId}::uuid`;
    return true;
  }, getWorkerPrisma());
}
