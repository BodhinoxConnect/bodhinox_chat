/**
 * v2.4-e1: the link-in-bio page's extras (more than 12 links and a sign-up block), behind LINK_PAGE_V2_ENABLED, exactly
 * 'true', read at run time on web and worker. Client-safe: no imports. Off = the page, its settings API and the public
 * routes behave exactly as before.
 */
export const linkPageV2Enabled = (env: Record<string, string | undefined> = process.env): boolean => env.LINK_PAGE_V2_ENABLED === 'true';
