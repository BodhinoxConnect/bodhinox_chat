/**
 * The page's own look at the Host header (v1.4-f). Paths that end in an image extension (/s/<handle>/x.png) skip the proxy, so for
 * them nobody has checked which address was used, and a client-sent marker header is still there. Only the Host counts here.
 * Both switches (shop, and tracked links of backlog 87) off: the Host is never looked at.
 */
import { hostOf, isAppHost, isShopHostname, anyCustomDomainEnabled } from './shop-domain-config';
import { domainShop } from './shop-domain-lookup';

/** The host name this page was asked on when it is not one of the app's own, else null. */
export async function foreignPageHost(): Promise<string | null> {
  if (!anyCustomDomainEnabled()) return null;
  // Loaded here only: the worker reads public-shop.ts too and has no Next request.
  const { headers } = await import('next/headers');
  const host = (await headers()).get('host');
  return isAppHost(host) ? null : hostOf(host);
}

/** Whether this shop may be shown here: any shop on the app's address, only its own on a shop's address, none on any other. */
export async function shopShownHere(handle: string): Promise<boolean> {
  const host = await foreignPageHost();
  return host === null || (isShopHostname(host) && (await domainShop(host))?.handle === handle);
}
