// ============================================================
// Campaign click tracking. A template whose URL button is exactly
// `<APP_URL>/r/{{1}}` is "trackable": each recipient's button gets its
// own token, and /r/<token> records the click and redirects to the
// campaign's stored HTTPS destination (never a URL from the request,
// so the redirect cannot be abused as an open redirect).
// ============================================================

import type { MessageTemplate } from '@/types';

/** The app origin the tracking button must point at. */
export function appOrigin(): string {
  return new URL(process.env.APP_URL || process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000').origin;
}

/** Index of the template's tracking URL button, or -1 when the template is not trackable. */
export function trackedButtonIndex(template: Pick<MessageTemplate, 'buttons'> | null | undefined, origin = appOrigin()): number {
  return (template?.buttons ?? []).findIndex((b) => b.type === 'URL' && b.url === `${origin}/r/{{1}}`);
}

/** A tracked destination must be an absolute HTTPS URL without credentials. */
export function validTrackedUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && value.length <= 2048;
  } catch {
    return false;
  }
}

/** Link tags of a campaign, added to its tracked destination when someone clicks. */
export interface UtmTags { source?: string | null; medium?: string | null; campaign?: string | null }
export const UTM_MAX = 100;
/** Longest link the redirect sends; a longer one goes out without tags. */
const TAGGED_URL_MAX = 4096;

/**
 * The destination with its utm_* tags. A tag already in the link is kept, never doubled. Appended as text, so the
 * customer's own query is not rewritten; values only ever enter percent-encoded after '?', and the result is
 * dropped (the plain destination is returned) if the scheme, host or path would differ.
 */
export function applyUtm(destination: string, utm: UtmTags | null | undefined): string {
  try {
    const url = new URL(destination);
    const pairs = ([['utm_source', utm?.source], ['utm_medium', utm?.medium], ['utm_campaign', utm?.campaign]] as const)
      .flatMap(([key, value]) => (value && !url.searchParams.has(key) ? [`${key}=${encodeURIComponent(value)}`] : []));
    if (!pairs.length) return destination;
    const at = destination.indexOf('#');
    const base = at < 0 ? destination : destination.slice(0, at);
    const joint = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&';
    const result = `${base}${joint}${pairs.join('&')}${at < 0 ? '' : destination.slice(at)}`;
    const out = new URL(result);
    const same = out.protocol === 'https:' && out.host === url.host && out.pathname === url.pathname;
    return same && result.length <= TAGGED_URL_MAX ? result : destination;
  } catch {
    return destination;
  }
}

export const CLICK_TOKEN = /^[0-9a-f]{32}$/;
/** Fills the link button of a test send; /r/test explains that test links are not tracked. */
export const TEST_CLICK_TOKEN = 'test';
