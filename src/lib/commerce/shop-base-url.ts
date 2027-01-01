/**
 * The one place that decides which address a shop link starts with (v1.4-f): the shop's own address while it is active, else the
 * app's /s/<handle>. Callers append the shop path ("/p/<id>", "/checkout/<token>"). Switch off: no query, the app address.
 * Old links keep working either way: the proxy sends an app-address shop page on to the shop's own address.
 */
import { appOrigin } from '@/lib/auth/csrf';
import type { TenantTransaction } from '@/lib/db/tenant';
import { shopCustomDomainEnabled, shopDomainOrigin, shortShopPath } from './shop-domain-config';
import { handleDomain } from './shop-domain-lookup';
import { absoluteUrl, shopOrigin } from './shop-seo';

/** Inside the caller's own tenant transaction (agents and above, or the worker; anyone else gets the app address). */
export async function shopBaseUrlTx(tx: TenantTransaction, accountId: string, handle: string): Promise<string> {
  if (shopCustomDomainEnabled()) {
    const [row] = await tx.$queryRaw<{ hostname: string }[]>`SELECT d.hostname FROM shop_domains d
      JOIN shop_storefronts s ON s.account_id=d.account_id AND s.published
      WHERE d.account_id=${accountId}::uuid AND d.status='active' AND d.purpose='shop'`;
    if (row) return shopDomainOrigin(row.hostname);
  }
  return `${appOrigin()}/s/${handle}`;
}

/**
 * Turns a shop page path ("/s/<handle>/p/x") into its public address, for pages that run without a transaction (canonical
 * addresses, the sitemap). With no app address configured the path stays as it is. A failed lookup falls back to the app address.
 */
export async function shopLinker(handle: string, origin = shopOrigin()): Promise<(path: string) => string> {
  const hostname = shopCustomDomainEnabled() ? await handleDomain(handle).catch(() => null) : null;
  if (hostname) return (path) => `${shopDomainOrigin(hostname)}${shortShopPath(path, handle)}`;
  return (path) => absoluteUrl(path, origin);
}
