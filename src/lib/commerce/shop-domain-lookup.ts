/**
 * Which shop an address belongs to, and back (v1.4-f). Both go through a SECURITY DEFINER lookup that answers only for an ACTIVE
 * address of a PUBLISHED shop. Kept 60 seconds per process from the moment it was asked, "no" answers included, so one visitor's page view is not a database
 * call per request; a change made in another process is therefore seen within 60 seconds. Errors are never kept.
 *
 * The maps live on globalThis: the proxy and the routes are separate bundles of one process and must share them.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';

export interface DomainShop { accountId: string; handle: string }

export const SHOP_DOMAIN_CACHE_MS = 60_000;
export const SHOP_DOMAIN_CACHE_MAX = 5_000;

interface Cache { hits: Map<string, { value: unknown; until: number }>; loading: Map<string, Promise<unknown>> }
const state = globalThis as typeof globalThis & { bodhinoxShopDomains?: Cache };
const cache = (): Cache => (state.bodhinoxShopDomains ??= { hits: new Map(), loading: new Map() });

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const { hits, loading } = cache();
  const hit = hits.get(key);
  if (hit && hit.until > Date.now()) return hit.value as T;
  const running = loading.get(key);
  if (running) return running as Promise<T>;
  const asked = Date.now();
  const started: Promise<T> = load().then((value) => {
    // Forgotten while it loaded: the answer may be from before the change, so it is used once and not kept.
    if (loading.get(key) === started) {
      hits.delete(key);
      hits.set(key, { value, until: asked + SHOP_DOMAIN_CACHE_MS });
      while (hits.size > SHOP_DOMAIN_CACHE_MAX) hits.delete(hits.keys().next().value as string);
    }
    return value;
  }).finally(() => { if (loading.get(key) === started) loading.delete(key); });
  loading.set(key, started);
  return started;
}

/** The published shop an active address opens, or null. Throws when the database cannot be asked. */
export function domainShop(hostname: string): Promise<DomainShop | null> {
  return cached(`host:${hostname}`, async () => {
    const [row] = await getWorkerPrisma().$queryRaw<{ account_id: string; handle: string }[]>`
      SELECT account_id::text AS account_id, handle FROM resolve_shop_domain(${hostname})`;
    return row ? { accountId: row.account_id, handle: row.handle } : null;
  });
}

/** The active address of a published shop, or null. Throws when the database cannot be asked. */
export function handleDomain(handle: string): Promise<string | null> {
  return cached(`handle:${handle}`, async () => {
    const [row] = await getWorkerPrisma().$queryRaw<{ hostname: string }[]>`SELECT hostname FROM resolve_shop_handle_domain(${handle})`;
    return row?.hostname ?? null;
  });
}

/** The workspace whose tracked links an active address opens (backlog 87), or null. Throws when the database cannot be asked. */
export function linkDomainAccount(hostname: string): Promise<string | null> {
  return cached(`links:${hostname}`, async () => {
    const [row] = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM resolve_link_domain(${hostname})`;
    return row?.account_id ?? null;
  });
}

/** Drop what this process remembers about an address and its shop, after a committed change. */
export function forgetShopDomain(hostname: string | null | undefined, handle: string | null | undefined): void {
  const { hits, loading } = cache();
  for (const key of [hostname && `host:${hostname}`, hostname && `links:${hostname}`, handle && `handle:${handle}`]) if (key) { hits.delete(key); loading.delete(key); }
}

export function clearShopDomainCacheForTests(): void {
  cache().hits.clear();
  cache().loading.clear();
}
