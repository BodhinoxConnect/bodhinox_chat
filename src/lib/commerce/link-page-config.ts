/**
 * v2.4-e1: the link-in-bio page's extra links (up to 100 instead of 12), behind LINK_PAGE_V2_ENABLED, exactly
 * 'true', read at run time on web and worker. Client-safe: no imports. Off = the page, its settings API and the public
 * routes behave exactly as before.
 */
export const linkPageV2Enabled = (env: Record<string, string | undefined> = process.env): boolean => env.LINK_PAGE_V2_ENABLED === 'true';
