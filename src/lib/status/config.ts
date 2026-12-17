/**
 * The public status page's switch (v1.4-n). Read at run time on web and worker; the server decides everything, so there is
 * no NEXT_PUBLIC_ copy. STATUS_PAGE_ENABLED must be exactly "true". With STATUS_PAGE_URL set to an outside https page,
 * /status only redirects there and everything else of the in-app page stays off.
 */
import { appOrigin } from '@/lib/auth/csrf';

export type StatusPageMode = 'off' | 'external' | 'in_app';
type Env = Record<string, string | undefined>;

/** The outside status page, or null: unset, not https, with a password in it, or our own address (a redirect loop). */
function outsideUrl(env: Env): string | null {
  const raw = env.STATUS_PAGE_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    let own: string | null = null;
    try { own = appOrigin(); } catch { /* no app address configured: nothing to compare with */ }
    return url.origin === own ? null : url.toString();
  } catch {
    return null;
  }
}

export function statusPageMode(env: Env = process.env): StatusPageMode {
  if (env.STATUS_PAGE_ENABLED !== 'true') return 'off';
  return outsideUrl(env) ? 'external' : 'in_app';
}

/** Where the status page is: null (off), the outside address, or /status. */
export function statusPageHref(env: Env = process.env): string | null {
  const mode = statusPageMode(env);
  return mode === 'off' ? null : mode === 'external' ? outsideUrl(env) : '/status';
}
