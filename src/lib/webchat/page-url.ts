// V1.2 website chat (v1.2-w2): the page a visitor chats from, reduced before it is stored. Pure.
// page_url keeps origin + path only (no query or fragment); utm_* come from the query; the referrer
// keeps its host only. Matching the page host against allowed_domains is hygiene for honest browsers,
// not a security boundary (frame-ancestors in v1.2-w4 enforces embedding).

export const PAGE_URL_MAX = 2048;
export const UTM_MAX = 200;

export interface Utm { source: string | null; medium: string | null; campaign: string | null; term: string | null; content: string | null }
export interface ParsedPage { pageUrl: string; host: string; utm: Utm }

const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'] as const;

/** An http(s) page URL reduced to origin + path (at most 2048), its host and its utm_* values; else null. */
export function parsePageUrl(input: unknown): ParsedPage | null {
  if (typeof input !== 'string' || !input || input.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  const pageUrl = `${url.origin}${url.pathname}`.slice(0, PAGE_URL_MAX);
  const utm = Object.fromEntries(UTM_KEYS.map((key) => {
    const value = url.searchParams.get(`utm_${key}`)?.trim();
    return [key, value ? value.slice(0, UTM_MAX) : null];
  })) as unknown as Utm;
  return { pageUrl, host, utm };
}

/** The referrer's lower-case host, or null. */
export function referrerHost(input: unknown): string | null {
  if (typeof input !== 'string' || !input || input.length > 8192) return null;
  try {
    const host = new URL(input).hostname.toLowerCase();
    return /^[a-z0-9.-]{1,255}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** Exact match, or `*.example.com` for its sub-domains only (not the apex). An empty list allows nothing. */
export function hostAllowed(host: string, allowedDomains: readonly string[]): boolean {
  const value = host.toLowerCase();
  return allowedDomains.some((domain) => domain.startsWith('*.')
    ? value.endsWith(domain.slice(1)) && value.length > domain.length - 1
    : value === domain);
}
