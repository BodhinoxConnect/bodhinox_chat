// Remembers the inbox's number and Instagram account filter per inbox (scope)
// across reloads, device-scoped like the contact panel choice. Only ids are
// stored, never names; a stored id the workspace no longer has reads as "all".

import type { InboxScope } from '@/lib/inbox/inbox-scope';

export interface AccountFilter {
  /** A WhatsApp number id, 'none', or null for all numbers. */
  numberId: string | null;
  /** An Instagram account id, 'none', or null for all accounts. */
  instagramAccountId: string | null;
}

export const NO_ACCOUNT_FILTER: AccountFilter = { numberId: null, instagramAccountId: null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const accountFilterKey = (scope: InboxScope) => `wacrm:inbox:account-filter:${scope}`;

const cleanId = (value: unknown): string | null =>
  value === 'none' ? 'none' : typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;

/** The stored value for an inbox of `scope`; junk reads as "all". A channel inbox keeps only its own filter. */
export function parseAccountFilter(raw: string | null, scope: InboxScope): AccountFilter {
  let value: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
  } catch {
    // A damaged value reads as "all".
  }
  return {
    numberId: scope === 'instagram' ? null : cleanId(value.numberId),
    instagramAccountId: scope === 'whatsapp' ? null : cleanId(value.instagramAccountId),
  };
}

/**
 * Drops an id that is not among the workspace's loaded numbers or accounts
 * (deleted, or from another workspace). An empty list is still loading, so
 * its id is kept until the list arrives.
 */
export function withoutStaleIds(filter: AccountFilter, numberIds: readonly string[], accountIds: readonly string[]): AccountFilter {
  const keep = (id: string | null, ids: readonly string[]) =>
    id === null || id === 'none' || ids.length === 0 || ids.includes(id) ? id : null;
  return { numberId: keep(filter.numberId, numberIds), instagramAccountId: keep(filter.instagramAccountId, accountIds) };
}

export function readAccountFilter(scope: InboxScope): AccountFilter {
  try {
    return parseAccountFilter(localStorage.getItem(accountFilterKey(scope)), scope);
  } catch {
    // localStorage can throw in private-browsing / sandboxed contexts (and does not exist on the server).
    return NO_ACCOUNT_FILTER;
  }
}

export function writeAccountFilter(scope: InboxScope, filter: AccountFilter): void {
  try {
    if (filter.numberId === null && filter.instagramAccountId === null) localStorage.removeItem(accountFilterKey(scope));
    else localStorage.setItem(accountFilterKey(scope), JSON.stringify(filter));
  } catch {
    // Persistence is best-effort; ignore storage failures.
  }
}
