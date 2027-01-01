/**
 * The proxy's part of a shop's own address (v1.4-f). Runs first in src/proxy.ts, and only while SHOP_CUSTOM_DOMAIN_ENABLED or
 * LINK_CUSTOM_DOMAIN_ENABLED (backlog 87: an address that opens tracked links and nothing else) is on.
 *
 * On a shop's own address only that shop exists: its pages (rewritten to /s/<handle>/...), its own public APIs, crash reports and robots.txt.
 * The dashboard, sign-in, every other API and every other shop answer a plain 404 here, before any session code could run, and no
 * staff cookie is read or set. A host name we do not know is a 404 too.
 *
 * On the app's own address nothing changes, except that a shop with an active address sends page views there, and a client-sent
 * marker header is dropped on the shop routes. Only the Host header names the host: request.nextUrl carries the server's own.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { requestIpKey } from '@/lib/auth/request-ip';
import { checkLocalRateLimit } from '@/lib/rate-limit';
import { isStaging } from '@/lib/runtime/app-env';
import { hostOf, isAppHost, isShopHostname, linkCustomDomainEnabled, SHOP_DOMAIN_HEADER, shopCustomDomainEnabled, shopDomainOrigin, shortShopPath } from './shop-domain-config';
import { domainShop, handleDomain, linkDomainAccount, type DomainShop } from './shop-domain-lookup';
import { SHOP_HANDLE } from './shop-templates';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { webFormsEnabled } from '@/lib/web-forms/config';

/** Public shop page views per client IP per minute (in memory, best effort). */
export const STORE_PAGE_BURST = { limit: 240, windowMs: 60_000 };

/**
 * The app's own top-level addresses (the folders of src/app, also inside route groups): never a page of a shop's own address, unless
 * the shop has that path itself ("/c/<category>"). A unit test compares this with the folders.
 */
export const APP_FOLDERS: ReadonlySet<string> = new Set([
  'ads', 'agents', 'analytics', 'api', 'appointments', 'auth', 'automation', 'automations', 'book', 'broadcasts', 'c', 'commerce',
  'contact', 'contacts', 'dashboard', 'data-deletion', 'device-approval', 'f', 'flows', 'fonts', 'forgot-password', 'forms', 'help',
  'inbox', 'instagram', 'join', 'login', 'manifest.webmanifest', 'mfa', 'my-booking', 'notifications', 'pipelines', 'platform',
  'pricing', 'privacy', 'r', 'reports', 'reset-password', 's', 'settings', 'shop', 'signup', 'status', 'support', 'tasks', 'templates', 'tickets',
  'terms', 'u', 'unsubscribe', 'verify-email', 'w', 'whatsapp', 'widget', 'workspaces',
]);

/**
 * 'f' (v2.4-f web forms) is the app's only while WEB_FORMS_ENABLED is on, and then only a form address (/f/<12-char key>), so
 * a seller's own redirects under /f keep working on the shop's address. 'tickets' (v2.2-e) is the app's only while
 * CUSTOMER_TICKETS_ENABLED is on, for the same reason. 'u' (v2.3-b, the stop link of an SMS) exists on the app's own address only, so it is
 * never the app's here.
 */
const WEB_FORM_PAGE = /^\/f\/[a-z0-9]{12}\/?$/;
const isAppPath = (pathname: string) => {
  const folder = pathname.split('/')[1];
  if (folder === 'tickets') return customerTicketsEnabled();
  if (folder === 'u') return false;
  return folder === 'f' ? webFormsEnabled() && WEB_FORM_PAGE.test(pathname) : APP_FOLDERS.has(folder);
};

const SHOP_PAGE = /^\/(?:(?:all|search|cart|account|wishlist|links|blog|collections|sitemap\.xml)?|(?:c|p|blog|collections|pages|checkout|account|track|preview)\/.+)$/;
const ACCOUNT_API = /^\/account\/api(?:\/|$)/;
/** Browser crash reports of the shop's pages: anonymous, without cookies, checked and limited by the route itself. */
const CRASH_API = '/api/ops/client-error';
const TOKEN_API = /^\/api\/public\/shop\/[A-Za-z0-9_-]{43}(?:\/|$)/;

/** The headers every answer of the proxy carries. */
function finish<T extends NextResponse>(response: T): T {
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (isStaging()) response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return response;
}

const text = (body: string | null, status: number, headers: Record<string, string> = {}) =>
  finish(new NextResponse(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers } }));
const missing = () => text('Not found', 404);

/** The request's headers with the marker set by us (a client-sent one never survives). */
function forwarded(request: NextRequest, host: string | null, handle?: string): Headers {
  const headers = new Headers(request.headers);
  headers.delete(SHOP_DOMAIN_HEADER);
  if (host) headers.set(SHOP_DOMAIN_HEADER, host);
  // The shop of the page: its not-found page and its language are read by it (src/proxy.ts does the same without own addresses).
  headers.delete('x-shop-handle');
  if (handle) headers.set('x-shop-handle', handle.slice(0, 64));
  return headers;
}
const pass = (request: NextRequest, host: string | null, handle?: string) => finish(NextResponse.next({ request: { headers: forwarded(request, host, handle) } }));

function overLimit(request: NextRequest): NextResponse | null {
  if (checkLocalRateLimit(`store:page:${requestIpKey(request)}`, STORE_PAGE_BURST).success) return null;
  return text('Too many requests', 429, { 'Retry-After': '60' });
}

/** 308, kept by browsers for five minutes only, so a seller can undo it. */
function moved(target: URL): NextResponse {
  const response = finish(NextResponse.redirect(target, 308));
  response.headers.set('Cache-Control', 'private, max-age=300');
  return response;
}

function robots(host: string): string {
  if (isStaging()) return 'User-Agent: *\nDisallow: /\n';
  return ['User-Agent: *', 'Allow: /', ...['/api/', '/cart', '/checkout', '/account', '/track'].map((p) => `Disallow: ${p}`), '',
    `Sitemap: ${shopDomainOrigin(host)}/sitemap.xml`, ''].join('\n');
}

async function onAppHost(request: NextRequest): Promise<NextResponse | null> {
  const { pathname, search } = request.nextUrl;
  if (pathname.startsWith('/api/public/store/') || pathname.startsWith('/api/public/shop/') || pathname === CRASH_API)
    return request.headers.has(SHOP_DOMAIN_HEADER) ? pass(request, null) : null;
  if (!pathname.startsWith('/s/')) return null;
  const limited = overLimit(request);
  if (limited) return limited;
  const [, handle, rest = ''] = pathname.match(/^\/s\/([^/]+)(\/.*)?$/) ?? [];
  const destination = request.headers.get('sec-fetch-dest');
  // A page view only: in-page data requests cannot follow a redirect to another site.
  if (handle && SHOP_HANDLE.test(handle) && ['GET', 'HEAD'].includes(request.method) && (!destination || destination === 'document') && !ACCOUNT_API.test(rest)) {
    // The address cannot be looked up: serve the page here, as before.
    const hostname = await handleDomain(handle).catch(() => null);
    if (hostname) return moved(new URL(`${shopDomainOrigin(hostname)}${shortShopPath(pathname, handle)}${search}`));
  }
  return pass(request, null, handle);
}

function onShopHost(request: NextRequest, host: string, { handle }: DomainShop): NextResponse {
  const { pathname } = request.nextUrl;
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (pathname.startsWith('/api/'))
    return (pathname === CRASH_API && request.method === 'POST') || pathname.startsWith(`/api/public/store/${handle}/`) || TOKEN_API.test(pathname) ? pass(request, host) : missing();
  if (pathname === '/s' || pathname.startsWith('/s/')) {
    const short = shortShopPath(pathname, handle);
    if (short === pathname) return missing();
    if (short.startsWith('/account/api/')) return pass(request, host);
    if (!read) return missing();
    const target = request.nextUrl.clone();
    // One leading slash only: "//other.site" would leave this address.
    target.pathname = short.replace(/^\/+/, '/');
    return moved(target);
  }
  if (!read || ACCOUNT_API.test(pathname)) return missing();
  if (pathname === '/robots.txt') return text(robots(host), 200);
  // Anything that is no page of the app goes to the shop as well: the seller's own redirects live there.
  if (!SHOP_PAGE.test(pathname) && isAppPath(pathname)) return missing();
  const limited = overLimit(request);
  if (limited) return limited;
  const target = request.nextUrl.clone();
  target.pathname = `/s/${handle}${pathname === '/' ? '' : pathname}`;
  return finish(NextResponse.rewrite(target, { request: { headers: forwarded(request, host, handle) } }));
}

/** A tracked link (backlog 87). Its route checks that the link is this workspace's (link-domain.ts). */
const LINK_PAGE = /^\/[cr]\/[A-Za-z0-9]+$/;

/** The answer for this request, or null when the proxy goes on as it always did. Runs while either kind of own address is on. */
export async function customShopResponse(request: NextRequest): Promise<NextResponse | null> {
  if (isAppHost(request.headers.get('host'))) return shopCustomDomainEnabled() ? onAppHost(request) : null;
  const host = hostOf(request.headers.get('host'));
  if (!isShopHostname(host)) return missing();
  let shop: DomainShop | null;
  let links: string | null = null;
  try {
    shop = shopCustomDomainEnabled() ? await domainShop(host) : null;
    if (!shop && linkCustomDomainEnabled()) links = await linkDomainAccount(host);
  } catch {
    return text('Service unavailable', 503, { 'Retry-After': '30' });
  }
  if (shop) return onShopHost(request, host, shop);
  // Only tracked links exist on a links' address: the proxy goes on with its own rules for them (bursts of clicks).
  return links && ['GET', 'HEAD'].includes(request.method) && LINK_PAGE.test(request.nextUrl.pathname) ? null : missing();
}
