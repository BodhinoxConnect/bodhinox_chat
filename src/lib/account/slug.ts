// Workspace link names: https://<APP_URL>/w/<slug>. A convenience entry that leads to sign-in and
// then into that workspace; never an access control (access stays membership + a live session).
// Pure, so the login page can check a `next` link's format without asking the server anything.
// The SQL backfill in prisma/migrations/20261208000000_account_slugs mirrors suggestWorkspaceSlug.

export const SLUG_MIN = 3;
export const SLUG_MAX = 32;
const FORMAT = /^[a-z0-9]([a-z0-9-]*[a-z0-9])$/;
export const FALLBACK_SLUG = 'workspace';

/** App routes and brand-sensitive words a workspace may not take. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'login', 'signup', 'logout', 'api', 'admin', 'platform', 'settings', 'app', 'www', 'w', 's', 'r', 'book', 'shop', 'join',
  'auth', 'help', 'privacy', 'terms', 'contact', 'pricing', 'dashboard', 'inbox', 'support', 'billing', 'status', 'meta',
  'facebook', 'whatsapp', 'instagram', 'bodhinox',
]);
const RESERVED_PREFIXES = ['whatsapp', 'meta-', 'facebook'];

export type SlugProblem = 'invalid_slug' | 'reserved_slug';

/** A typed link name, trimmed and lowercased (not yet validated). */
export function normalizeSlug(raw: unknown): string | null {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : null;
}

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug) || RESERVED_PREFIXES.some((prefix) => slug.startsWith(prefix));
}

/** Why a (normalized) link name cannot be used, or null when it can. */
export function slugProblem(slug: string): SlugProblem | null {
  if (slug.length < SLUG_MIN || slug.length > SLUG_MAX || !FORMAT.test(slug) || slug.includes('--')) return 'invalid_slug';
  return isReservedSlug(slug) ? 'reserved_slug' : null;
}

export const isValidSlug = (slug: string): boolean => slugProblem(slug) === null;

const trimDashes = (value: string) => value.replace(/^-+|-+$/g, '');

/** A usable link name from a workspace name: ASCII letters and digits, other runs become "-". */
export function suggestWorkspaceSlug(name: string): string {
  const base = trimDashes(trimDashes(name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, SLUG_MAX));
  return isValidSlug(base) ? base : FALLBACK_SLUG;
}

/** `base` with "-n" appended (n >= 2), cut so the whole stays within SLUG_MAX. */
export function slugWithSuffix(base: string, n: number): string {
  if (n < 2) return base;
  const suffix = `-${n}`;
  return `${trimDashes(base.slice(0, SLUG_MAX - suffix.length))}${suffix}`;
}

/** The slug of a `/w/<slug>` path, when the path is exactly that and the slug is well formed. */
export function workspaceLinkSlug(path: string | null | undefined): string | null {
  const match = typeof path === 'string' ? /^\/w\/([^/?#]+)$/.exec(path) : null;
  return match && isValidSlug(match[1]) ? match[1] : null;
}
