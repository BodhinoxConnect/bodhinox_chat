// The browser hand-off of the phone app: its switch, and what the proxy adds to its pages. Kept apart from handoff.ts so
// the proxy and the root layout load no database code.

/** MOBILE_HANDOFF_ENABLED: exactly 'true' (web only), read at run time. Off: no address is made and every page says the link has ended. */
export function mobileHandoffEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MOBILE_HANDOFF_ENABLED === 'true';
}

export const HANDOFF_PAGE_PATH = '/m/handoff';
export const HANDOFF_COMPLETE_PATH = '/api/mobile/handoff/complete';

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
