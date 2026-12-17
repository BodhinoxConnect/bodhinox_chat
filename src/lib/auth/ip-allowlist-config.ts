/**
 * v1.4-s: sign-in only from chosen IP addresses.
 * No server-only imports: the settings and console screens read the build-time mirror.
 */
type Env = Record<string, string | undefined>;

/** Exactly `true`, web only. Off: no list is read, saved lists are ignored and the routes answer 404. */
export function ipAllowlistEnabled(env: Env = process.env): boolean {
  return env.IP_ALLOWLIST_ENABLED === 'true';
}
/** Build-time mirror for the browser; the routes still answer 404 unless the server switch is on. */
export function ipAllowlistUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_IP_ALLOWLIST_ENABLED === 'true';
}

/** Addresses or ranges per workspace (also the table's check constraint). */
export const IP_ALLOWLIST_MAX = 50;
export const IP_ALLOWLIST_CACHE_MS = 60_000;
