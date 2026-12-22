// Dashboard pages that only redirect to a fixed new address. src/proxy.ts answers them as an HTTP 307, because the
// dashboard shell renders only its spinner on the server, so a page's own redirect() waits for the whole app to start.
// Fixed targets only: a redirect that needs a database read (the inbox ones) must stay in its page.
export const MOVED_PAGES = {
  '/whatsapp/automations': '/automation?channel=whatsapp',
  '/instagram/automations': '/automation?channel=instagram',
  '/instagram/basics': '/automation/basic?channel=instagram',
} as const satisfies Record<string, string>;

export type MovedPage = keyof typeof MOVED_PAGES;

/** The new address of a moved page (exact path only), or null. */
export function movedPageTarget(pathname: string): string | null {
  return Object.hasOwn(MOVED_PAGES, pathname) ? MOVED_PAGES[pathname as MovedPage] : null;
}
