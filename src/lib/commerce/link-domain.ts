/**
 * A workspace's own address for its tracked links (backlog 87), behind LINK_CUSTOM_DOMAIN_ENABLED: links.brand.com/r/<token> and
 * links.brand.com/c/<code>. Claim, proof, the daily check and the staff steps are those of a shop's address (shop-domains.ts).
 *
 * Every link also works on the app's own address for ever. An own address opens its own workspace's links only.
 * Switch off: no query, and the Host is never looked at.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { hostOf, isAppHost, isShopHostname, LINK_UNCHECKED_DAYS, linkCustomDomainEnabled, shopDomainOrigin } from './shop-domain-config';
import { linkDomainAccount } from './shop-domain-lookup';

/**
 * Shows the rows of links addresses to the rest of this transaction. The policy links_known hides them from everybody who does not
 * ask, so that an older release, which does not know `purpose`, never takes one for the address of the shop.
 */
export async function seeLinkAddresses(tx: TenantTransaction): Promise<void> {
  await tx.$queryRaw`SELECT set_config('app.link_domains', 'on', true)`;
}

/**
 * What a new link starts with, or null for the standard address: also from the first daily check that missed a DNS record, and
 * while no check got an answer for LINK_UNCHECKED_DAYS.
 * Inside the caller's own tenant transaction (agents and above, or the worker).
 */
export async function linkOriginTx(tx: TenantTransaction, accountId: string): Promise<string | null> {
  if (!linkCustomDomainEnabled()) return null;
  await seeLinkAddresses(tx);
  const [row] = await tx.$queryRaw<{ hostname: string }[]>`SELECT hostname FROM shop_domains
    WHERE account_id=${accountId}::uuid AND purpose='links' AND status='active' AND missed_at IS NULL
      AND last_checked_at > now() - make_interval(days => ${LINK_UNCHECKED_DAYS}::int)`;
  return row ? shopDomainOrigin(row.hostname) : null;
}

/** Whose links this request may open: null = anyone's (the app's address), a workspace's id, or 'none'. Throws when the database cannot be asked. */
export async function linkAccountOf(request: Request): Promise<string | null> {
  const host = request.headers.get('host');
  if (!linkCustomDomainEnabled() || isAppHost(host)) return null;
  const name = hostOf(host);
  return (isShopHostname(name) && (await linkDomainAccount(name))) || 'none';
}

/** Whether a link of `accountId` may open where linkAccountOf() said `only`. */
export const linkOpensHere = (only: string | null, accountId: string): boolean => only === null || only === accountId;

/** Whether a web address leads to somebody's links address: it could send a visitor round in a circle. Worker transactions only. */
export async function isLinkAddressTx(tx: TenantTransaction, url: string): Promise<boolean> {
  if (!linkCustomDomainEnabled()) return false;
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM resolve_link_domain(${new URL(url).hostname})`).length > 0;
}

/** The same for the workspace's own links address, for a member's transaction. */
export async function isOwnLinkAddressTx(tx: TenantTransaction, accountId: string, url: string): Promise<boolean> {
  if (!linkCustomDomainEnabled()) return false;
  await seeLinkAddresses(tx);
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_domains WHERE account_id=${accountId}::uuid AND purpose='links'
    AND status<>'removing' AND hostname=${new URL(url).hostname}`).length > 0;
}
