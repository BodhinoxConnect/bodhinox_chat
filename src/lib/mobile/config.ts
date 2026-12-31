// The browser hand-off of the phone app: its switch, and what the proxy adds to its pages. Kept apart from handoff.ts so
// the proxy and the root layout load no database code.

/** MOBILE_HANDOFF_ENABLED: exactly 'true' (web only), read at run time. Off: no address is made and every page says the link has ended. */
export function mobileHandoffEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MOBILE_HANDOFF_ENABLED === 'true';
}

export const HANDOFF_PAGE_PATH = '/m/handoff';
export const HANDOFF_COMPLETE_PATH = '/api/mobile/handoff/complete';
/** Where the sign-in of an integration ends, whatever happened. Never an address from a request. */
export const HANDOFF_DONE_PATH = `${HANDOFF_PAGE_PATH}/done`;
/** What that page can say; none = connected. */
export const HANDOFF_RESULTS = ['ended', 'cancelled', 'notAdmin', 'notAvailable', 'full', 'elsewhere', 'access', 'partly', 'notFinished'] as const;
export type HandoffResult = (typeof HANDOFF_RESULTS)[number];
/** Said below the result, with Shopify: the app may still be in the store that was replaced; cancelling orders was not allowed. */
export type HandoffNote = 'app_left' | 'cancel_not_allowed';

/** One cookie cannot have two paths: one for the page, one for the completion route, one for the integrations' callbacks. */
export const handoffCookieName = (kind: 'page' | 'api' | 'callback') => `${process.env.NODE_ENV === 'production' ? '__Secure-' : ''}bnx_handoff_${kind}`;

const CALLBACKS = /^\/api\/integrations\/(shopify|google-sheets|zoom|crm\/[a-z]+)\/callback$/;
/** A provider's answer in a browser that holds a hand-off: its callback decides, without a look at a website sign-in there. */
export const handoffCallbackRequest = (method: string, pathname: string, has: (cookie: string) => boolean): boolean =>
  mobileHandoffEnabled() && method === 'GET' && CALLBACKS.test(pathname) && has(handoffCookieName('callback'));

/** The enforced policy of a hand-off page: our own scripts (by nonce) and Meta's sign-in script, nothing else. */
export function handoffCsp(nonce: string, dev = process.env.NODE_ENV !== 'production'): string {
  return [
    "default-src 'none'",
    // next dev needs eval; a production build does not.
    `script-src 'self' 'nonce-${nonce}' https://connect.facebook.net${dev ? " 'unsafe-eval'" : ''}`,
    // Components and the toaster set inline styles.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' https://www.facebook.com https://web.facebook.com${dev ? ' ws:' : ''}`,
    'frame-src https://www.facebook.com https://web.facebook.com',
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
