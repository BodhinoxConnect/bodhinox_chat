/**
 * The shop's own web address (v1.4-f), behind SHOP_CUSTOM_DOMAIN_ENABLED: the switch and the pure host and path rules.
 * No database and no Node modules, so the proxy, the pages, the worker and the browser bundle can all read it.
 *
 * Off = exactly as before: nobody looks at the Host header and a client-sent marker header is ignored.
 */
type Env = Record<string, string | undefined>;

export const shopCustomDomainEnabled = (env: Env = process.env): boolean => env.SHOP_CUSTOM_DOMAIN_ENABLED === 'true';

/** Backlog 87: a workspace's own address for its tracked links (/r/ and /c/). Its own switch, with the shop's on or off. */
export const linkCustomDomainEnabled = (env: Env = process.env): boolean => env.LINK_CUSTOM_DOMAIN_ENABLED === 'true';

/** New links go back to the standard address when the links' own one got no answer from the DNS for this many days. */
export const LINK_UNCHECKED_DAYS = 3;

/** What an own address opens (shop_domains.purpose). */
export type DomainPurpose = 'shop' | 'links';
export const domainPurposeEnabled = (purpose: DomainPurpose): boolean => (purpose === 'links' ? linkCustomDomainEnabled() : shopCustomDomainEnabled());
export const anyCustomDomainEnabled = (): boolean => shopCustomDomainEnabled() || linkCustomDomainEnabled();

/** Request header the proxy sets (and nobody else may) on a request that came in on a shop's own address: its host name. */
export const SHOP_DOMAIN_HEADER = 'x-shop-domain';

/** The same shape as the CHECK on shop_domains.hostname. The last label starts with a letter, so an IP address never matches. */
const HOSTNAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
export const isShopHostname = (value: string): boolean => value.length <= 253 && HOSTNAME.test(value);

/** Second labels that belong to the country ending ("brand.co.in" is a root address, like "brand.com"). */
const COUNTRY_SECOND = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'gen', 'firm', 'ind', 'or', 'ne']);

/** How many labels the root of a host name has: 2 (brand.com), or 3 for a country second level (brand.co.in). */
function rootLabels(labels: readonly string[]): number {
  const last = labels.at(-1) ?? '', second = labels.at(-2) ?? '';
  return last.length === 2 && COUNTRY_SECOND.has(second) ? 3 : 2;
}

const RESERVED = ['railway.app', 'railway.internal', 'localhost', 'local', 'test', 'example', 'invalid'];
const under = (host: string, parent: string): boolean => host === parent || host.endsWith(`.${parent}`);

/** A Host header value without its port and trailing dot, lower case. */
export function hostOf(value: string | null | undefined): string {
  const raw = (value ?? '').trim().toLowerCase();
  const bare = raw.startsWith('[') ? raw.replace(/^(\[[^\]]*\]).*$/, '$1') : raw.replace(/:\d*$/, '');
  return bare.replace(/\.$/, '');
}

/** The host names this app itself answers on, from its configuration. CHAT_LINK_BASE_URL is the short one of the tracked links: printed QR codes carry it. */
export function appHosts(env: Env = process.env): string[] {
  const hosts = new Set<string>();
  for (const url of [env.APP_URL, env.NEXT_PUBLIC_APP_URL, env.CHAT_LINK_BASE_URL]) {
    try { if (url) hosts.add(new URL(url).hostname.toLowerCase()); } catch { /* not an address */ }
  }
  for (const host of [env.RAILWAY_PUBLIC_DOMAIN, ...(env.SHOP_APP_HOSTS ?? '').split(',')]) if (hostOf(host)) hosts.add(hostOf(host));
  return [...hosts];
}

/** Whether a Host header is the app's own (or the hosting platform's). A missing Host counts as the app. */
export function isAppHost(value: string | null | undefined, env: Env = process.env): boolean {
  const host = hostOf(value);
  if (!host || ['localhost', '127.0.0.1', '[::1]', 'healthcheck.railway.app'].includes(host)) return true;
  return host.endsWith('.up.railway.app') || host.endsWith('.railway.internal') || appHosts(env).includes(host);
}

export type ParsedShopHostname = { hostname: string; error?: undefined } | { hostname?: undefined; error: 'invalid_domain' | 'needs_subdomain' };

/**
 * The address a seller typed, as a host name. A pasted "https://shop.brand.com/" is accepted; any other path, a port, a user or a
 * query is not. A root address (brand.com, brand.co.in) is refused: it cannot hold a CNAME at most DNS providers, and our HSTS
 * header covers sub-domains, so on a root it would reach the seller's other sites.
 */
export function parseShopHostname(raw: unknown, hosts: readonly string[] = appHosts()): ParsedShopHostname {
  if (typeof raw !== 'string' || raw.length > 300) return { error: 'invalid_domain' };
  const hostname = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/\.$/, '');
  if (!isShopHostname(hostname) || RESERVED.some((parent) => under(hostname, parent))) return { error: 'invalid_domain' };
  for (const host of hosts) {
    const labels = host.split('.');
    if (under(hostname, host) || (labels.length > 1 && under(hostname, labels.slice(-rootLabels(labels)).join('.')))) return { error: 'invalid_domain' };
  }
  const labels = hostname.split('.');
  return labels.length <= rootLabels(labels) ? { error: 'needs_subdomain' } : { hostname };
}

/** "/s/<handle>/p/x" as it reads on the shop's own address ("/p/x"); anything else unchanged. Query and hash are kept. */
export function shortShopPath(path: string, handle: string): string {
  const base = `/s/${handle}`;
  if (!path.startsWith(base)) return path;
  const rest = path.slice(base.length);
  if (rest === '') return '/';
  if (rest.startsWith('/')) return rest;
  return rest.startsWith('?') || rest.startsWith('#') ? `/${rest}` : path;
}

/** The origin of a shop's own address. Outside production: plain http on the app's port, so a *.localhost name works locally. */
export function shopDomainOrigin(hostname: string, env: Env = process.env): string {
  if (env.NODE_ENV === 'production') return `https://${hostname}`;
  let port = '';
  try { port = new URL(env.APP_URL ?? env.NEXT_PUBLIC_APP_URL ?? '').port; } catch { /* no app address configured */ }
  return `http://${hostname}${port ? `:${port}` : ''}`;
}

/** The shop's own address this request came in on, or null (the app's address, or the switch is off). */
export function customShopHost(headers: Pick<Headers, 'get'>, env: Env = process.env): string | null {
  if (!shopCustomDomainEnabled(env)) return null;
  const host = headers.get(SHOP_DOMAIN_HEADER);
  return host && isShopHostname(host) ? host : null;
}
