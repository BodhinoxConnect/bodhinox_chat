import { NextResponse, type NextRequest } from 'next/server';
import {
  assertMutation,
  resolveEnrollmentSession,
  resolveSession,
} from '@/lib/auth/session';
import { cookieNames } from '@/lib/auth/cookies';
import { AuthError } from '@/lib/auth/errors';
import { setRouteHeader } from '@/lib/auth/route-header';
import { requestIpKey } from '@/lib/auth/request-ip';
import { postLoginPath } from '@/lib/auth/callback';
import { checkLocalRateLimit } from '@/lib/rate-limit';
import { webchatEnabled, webchatPopupsEnabled } from '@/lib/webchat/config';
import { webFormsEnabled } from '@/lib/web-forms/config';
import { incomingHooksEnabled } from '@/lib/integrations/incoming-hooks/config';
import { chatSourceTrackingEnabled, CLICK_BURST_PER_IP, UNCOUNTED_HEADER } from '@/lib/chat-links/config';
import { DENY, frameGuard } from '@/lib/webchat/frame-headers';
import { HANDOFF_COMPLETE_PATH, HANDOFF_PAGE_PATH, handoffCallbackRequest, handoffCsp } from '@/lib/mobile/config';
import { isStaging } from '@/lib/runtime/app-env';
import { shopCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { customShopResponse, STORE_PAGE_BURST } from '@/lib/commerce/shop-host-proxy';
import { statusPageMode } from '@/lib/status/config';
import { AUTOMATION_RULES_PATH, AUTOMATION_SEQUENCES_PATH } from '@/components/layout/sections';
import { movedPageTarget } from '@/lib/channels/moved-pages';

const protectedPaths = [
  '/dashboard',
  '/analytics',
  '/inbox',
  '/contacts',
  '/pipelines',
  '/broadcasts',
  '/ads',
  '/automations',
  '/automation',
  '/flows',
  '/forms',
  '/templates',
  '/commerce',
  '/agents',
  '/appointments',
  '/tasks',
  '/tickets',
  '/notifications',
  '/workspaces',
  '/reports',
  '/settings',
  // Khaga Support's full page (the API under /api/support checks the session itself).
  '/support',
  // Channel sections (Stage 1): /whatsapp/... and /instagram/...
  '/whatsapp',
  '/instagram',
  // Platform console: signed-out visitors go to login; the console layout itself answers 404 to
  // everyone who is not an allowlisted, MFA-verified platform admin (or without PLATFORM_DATABASE_URL).
  '/platform',
  // Workspace links (/w/<slug>): signed-out visitors go to login?next=/w/<slug>; the page resolves
  // the link only among the signed-in user's own memberships.
  '/w',
];
/** An old /automation?kind=rule|sequence link opens that list's own tab, with its channel kept. */
function automationKindTarget(url: URL): string | null {
  if (url.pathname !== '/automation') return null;
  const kind = url.searchParams.get('kind');
  const path = kind === 'rule' ? AUTOMATION_RULES_PATH : kind === 'sequence' ? AUTOMATION_SEQUENCES_PATH : null;
  if (!path) return null;
  const channel = url.searchParams.get('channel');
  return channel === 'whatsapp' || channel === 'instagram' ? `${path}?channel=${channel}` : path;
}

/**
 * The page to come back to after signing in: the path only, except /inbox/open (v2.1-k), which keeps its phone number as digits only, so a
 * CRM link still opens the chat after the sign-in.
 */
function loginNextOf(url: URL): string {
  if (url.pathname !== '/inbox/open') return url.pathname;
  const digits = (url.searchParams.get('phone') ?? '').replace(/\D/g, '').slice(0, 15);
  return digits ? `${url.pathname}?phone=${digits}` : url.pathname;
}

export async function proxy(request: NextRequest) {
  // The address, for code without the request (v3.2-a custom roles). Set before anything else, so every answer below
  // forwards ours and never one the caller sent.
  setRouteHeader(request.headers, request.nextUrl.pathname);
  // A shop's own web address (v1.4-f): only that shop's pages and APIs exist there. Null = the app's own address, as always.
  if (shopCustomDomainEnabled()) {
    const shop = await customShopResponse(request);
    if (shop) return shop;
  }
  const pathname = request.nextUrl.pathname;
  // Which shop a page belongs to is said only below and in shop-host-proxy.ts, never by the visitor.
  request.headers.delete('x-shop-handle');
  const response = NextResponse.next({ request: { headers: new Headers(request.headers) } });
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Staging (APP_ENV) is never indexed, including shop pages that set `index: true` themselves.
  if (isStaging()) {
    // robots.txt stays a static file built for production; staging answers it here instead.
    if (pathname === '/robots.txt')
      return new NextResponse('User-Agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' } });
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  // Website chat (v1.2-w4). The loader does not exist while WEBCHAT_ENABLED is off. The chat frame may be
  // framed only by its widget's allowed domains (enforced frame-ancestors); anything else under
  // /widget/frame keeps DENY and the page answers its normal 404. No session lookup here. The check
  // ignores case because next.config.ts header rules do: /WIDGET/FRAME/<key> has no X-Frame-Options
  // from there, and frameGuard denies every path that is not exactly /widget/frame/<key>.
  if (pathname === '/widget/v1.js' && !webchatEnabled())
    return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (pathname === '/widget/popups-v1.js' && !webchatPopupsEnabled())
    return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (pathname.toLowerCase().startsWith('/widget/frame/')) {
    const guard = await frameGuard(request, pathname);
    if (guard.kind === 'limited') {
      const retryAfter = Math.max(1, Math.ceil((guard.result.reset - Date.now()) / 1000));
      return new NextResponse('Too many requests', { status: 429, headers: { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store', ...DENY } });
    }
    // The frame marker reaches the page only from here (a client-sent one is dropped), so the root
    // layout trims the message catalogue only for a real, allowed frame.
    const forwarded = new Headers(request.headers);
    forwarded.delete('x-webchat-frame');
    if (guard.kind === 'allow') forwarded.set('x-webchat-frame', '1');
    const framed = NextResponse.next({ request: { headers: forwarded } });
    for (const name of ['Referrer-Policy', 'X-Robots-Tag']) {
      const value = response.headers.get(name);
      if (value) framed.headers.set(name, value);
    }
    if (guard.kind === 'deny') for (const [name, value] of Object.entries(DENY)) framed.headers.set(name, value);
    else framed.headers.set('Content-Security-Policy', guard.csp);
    return framed;
  }
  // The phone app's hand-off page: anonymous, with an enforced policy (Next puts the nonce on its scripts from the request
  // header) and without a referrer, because the address holds a one-time code. The marker trims the message catalogue.
  if (pathname === HANDOFF_PAGE_PATH || pathname.startsWith(`${HANDOFF_PAGE_PATH}/`)) {
    const nonce = btoa(crypto.randomUUID());
    const csp = handoffCsp(nonce);
    const forwarded = new Headers(request.headers);
    forwarded.set('Content-Security-Policy', csp);
    // For the root layout's own inline script.
    forwarded.set('x-nonce', nonce);
    forwarded.set('x-webchat-frame', 'handoff');
    const page = NextResponse.next({ request: { headers: forwarded } });
    const robots = response.headers.get('X-Robots-Tag');
    if (robots) page.headers.set('X-Robots-Tag', robots);
    page.headers.set('Content-Security-Policy', csp);
    page.headers.set('Referrer-Policy', 'no-referrer');
    return page;
  }
  // Authentication endpoints enforce their own pre-auth/session CSRF protections.
  // Public booking and storefront endpoints are anonymous (the storefront is
  // gated by its own contact-bound token): each mutation checks its own Origin,
  // and a staff session cookie must neither 401 nor demand the staff CSRF header there.
  if (pathname.startsWith('/api/auth/') || pathname === '/auth/callback' || pathname === '/api/health' ||
    pathname.startsWith('/api/public/booking/') || pathname.startsWith('/api/public/shop/') ||
    pathname.startsWith('/api/public/store/') ||
    // The "stop promotional SMS" button (v2.3-b): anonymous and always on; it checks its own Origin.
    pathname.startsWith('/api/public/sms-stop/') ||
    // Website chat visitor API (v1.2-w2, only while WEBCHAT_ENABLED is on): anonymous, the credential is a
    // bearer visitor token in a header, and each POST checks its own Origin.
    (webchatEnabled() && pathname.startsWith('/api/public/webchat/')) ||
    // Web forms (v2.4-f, only while WEB_FORMS_ENABLED is on): anonymous; each POST checks its own Origin.
    (webFormsEnabled() && pathname.startsWith('/api/public/forms/')) ||
    // Incoming webhook links (v1.2-d, only while INCOMING_HOOKS_ENABLED is on): server to server, the token in the
    // path is the only credential, so a stray staff cookie must neither 401 nor demand the CSRF header.
    (incomingHooksEnabled() && pathname.startsWith('/api/hooks/in/')) ||
    // The public status page (v1.4-n, only while it is served in the app): anonymous. Subscribe and confirm check their own Origin;
    // one-click unsubscribe is posted by mail providers, and its signed token can only unsubscribe.
    (pathname.startsWith('/api/public/status/') && statusPageMode() === 'in_app') ||
    // The hand-off page's own route: its credential is the hand-off cookie, it checks Origin and its own CSRF value, and it
    // ignores a website sign-in in the same browser, which must neither 401 nor demand the staff CSRF header. Exactly this path.
    pathname === HANDOFF_COMPLETE_PATH ||
    // The answer of a provider's sign-in that was started on that page: the callback itself decides whose it is.
    handoffCallbackRequest(request.method, pathname, (cookie) => request.cookies.has(cookie)) ||
    // The SOP support app (server to server): the HMAC signature is the only authentication, checked by the route.
    pathname.startsWith('/api/support-link/'))
    return response;
  // The public shop pages (/s/<handle>): anonymous and indexable, so a burst
  // budget per client IP keeps one visitor from hammering the catalogue (per process:
  // a database write per anonymous page view is not worth it for a best-effort burst).
  if (pathname.startsWith('/s/')) {
    if (!checkLocalRateLimit(`store:page:${requestIpKey(request)}`, STORE_PAGE_BURST).success)
      return new NextResponse('Too many requests', { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' } });
    // The shop's not-found page gets no params from Next, so the handle goes along as a header; one sent by the client is overwritten.
    const headers = new Headers(request.headers);
    headers.set('x-shop-handle', pathname.split('/')[2].slice(0, 64));
    // Only a shop's own address may name itself (shop-host-proxy.ts).
    headers.delete('x-shop-domain');
    const page = NextResponse.next({ request: { headers } });
    for (const name of ['Referrer-Policy', 'X-Robots-Tag']) {
      const value = response.headers.get(name);
      if (value) page.headers.set(name, value);
    }
    return page;
  }
  // Tracked chat links (/c/<code>, v1.3-j): anonymous, the same kind of burst budget. One address can be a whole edge of
  // visitors (requestIpKey), so over it nobody is refused: the route opens WhatsApp without counting, from a short cache.
  // The marker reaches the route only from here. Off: the route answers 404.
  if (pathname.startsWith('/c/') && chatSourceTrackingEnabled()) {
    const forwarded = new Headers(request.headers);
    forwarded.delete(UNCOUNTED_HEADER);
    if (!checkLocalRateLimit(`chatlink:${requestIpKey(request)}`, CLICK_BURST_PER_IP).success) forwarded.set(UNCOUNTED_HEADER, '1');
    const passed = NextResponse.next({ request: { headers: forwarded } });
    for (const name of ['Referrer-Policy', 'X-Robots-Tag']) {
      const value = response.headers.get(name);
      if (value) passed.headers.set(name, value);
    }
    return passed;
  }
  const protectedPage = protectedPaths.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`)
  );
  const authPage = ['/login', '/signup', '/forgot-password'].includes(pathname);
  const hasCookie =
    request.cookies.has(cookieNames().access) ||
    request.cookies.has(cookieNames().refresh);
  if (!protectedPage && !authPage && !pathname.startsWith('/api/'))
    return response;
  try {
    const context = hasCookie ? await resolveSession(request) : null;
    if (
      !context &&
      hasCookie &&
      (protectedPage || authPage) &&
      (await resolveEnrollmentSession(request))
    ) {
      const target = request.nextUrl.clone();
      target.pathname = '/mfa';
      target.search = '';
      target.searchParams.set('next', postLoginPath(request.nextUrl.searchParams.get('invite'), request.nextUrl.searchParams.get('next') ?? (protectedPage ? loginNextOf(request.nextUrl) : null)));
      return NextResponse.redirect(target);
    }
    if (
      pathname.startsWith('/api/') &&
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      hasCookie
    ) {
      if (!context)
        return NextResponse.json(
          { error: 'Authentication required' },
          { status: 401 }
        );
      await assertMutation(request, context);
    }
    if (context && authPage) {
      const target = request.nextUrl.clone(),
        invite = request.nextUrl.searchParams.get('invite');
      const destination = new URL(postLoginPath(invite, request.nextUrl.searchParams.get('next')), target.origin);
      target.pathname = destination.pathname;
      target.search = '';
      target.search = destination.search;
      return NextResponse.redirect(target);
    }
    // A refresh cookie allows only the public shell to boot and refresh via POST; every API still authorizes independently.
    if (
      !context &&
      protectedPage &&
      !request.cookies.has(cookieNames().refresh)
    ) {
      const target = request.nextUrl.clone();
      target.pathname = '/login';
      target.search = '';
      target.searchParams.set('next', loginNextOf(request.nextUrl));
      return NextResponse.redirect(target);
    }
    // Answered here, not by redirect() in the page: the dashboard shell renders only its spinner on the server, so a
    // page's redirect waits in the browser for the whole app to start, and a slow device sits on the old URL.
    // The moved-page table holds fixed paths only; the inbox redirects stay in their pages because they read the database.
    const moved =
      automationKindTarget(request.nextUrl) ??
      (request.method === 'GET' || request.method === 'HEAD' ? movedPageTarget(pathname) : null);
    if (moved) return NextResponse.redirect(new URL(moved, request.nextUrl));
    return response;
  } catch (error) {
    if (error instanceof AuthError)
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    return NextResponse.json(
      { error: 'Authentication service unavailable' },
      { status: 503 }
    );
  }
}
export const config = {
  // Not the upload of Instagram post files (v3.3-d): the proxy keeps the whole body of a request in memory and cuts it at 32 MB
  // (next.config.ts). That route checks the session, Origin and CSRF itself.
  matcher: [
    '/api/((?!instagram/posts/media$).*)',
    '/((?!_next/static|_next/image|favicon.ico|api/instagram/posts/media$|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
