// Console tenant list (the Subscribers table) and detail. Everything comes from
// crm_platform_tenants / crm_platform_tenant: ids, names, link name, owner
// name and email, plan, statuses and dates, member and connected-channel
// counts, the newest member sign-in and the stored usage counters of the
// current month. No customer content.

import { platformDeletionOrders, platformTenant, platformTenants, type KeysetCursor } from './db';
import { TENANT_STATE_FILTERS, type PlatformTenantDetail, type PlatformTenantRow, type TenantStateFilter } from '@/types/platform';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAN_ID = /^[a-z][a-z0-9_]{0,31}$/;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export interface PageQuery {
  cursor: KeysetCursor | null;
  limit: number;
}

// `<created_at at microsecond precision>|<row id>`; an older client's bare ISO time (no id) still reads.
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)(?:\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?$/i;

/** The next page's cursor (opaque to the console): the last row's position, or null after a short page. */
export const nextCursor = (rows: { cursorAt: string }[], ids: string[], limit: number): string | null =>
  rows.length === limit && rows.length > 0 ? `${rows[rows.length - 1].cursorAt}|${ids[ids.length - 1]}` : null;

/** A row without its paging position (the cursor is only ever sent as nextCursor). */
export function withoutCursor<T extends { cursorAt: string }>(row: T): Omit<T, 'cursorAt'> {
  const rest: Partial<T> = { ...row };
  delete rest.cursorAt;
  return rest as Omit<T, 'cursorAt'>;
}

/** cursor = the previous page's nextCursor; limit 1..100 (default 50). Null when malformed. */
export function parsePageQuery(params: URLSearchParams): PageQuery | null {
  const rawCursor = params.get('cursor');
  let cursor: KeysetCursor | null = null;
  if (rawCursor) {
    const match = CURSOR.exec(rawCursor);
    if (!match || Number.isNaN(new Date(match[1]).getTime())) return null;
    cursor = { at: match[1], id: match[2]?.toLowerCase() ?? null };
  }
  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  return { cursor, limit };
}

export interface TenantListRow extends PlatformTenantRow {
  /** A closing workspace past its purge date (the workspace.purge job deletes it when WORKSPACE_PURGE_ENABLED=true). */
  purgeDue: boolean;
  /** A platform admin ordered it deleted; the worker is removing it. */
  deletionOrdered: boolean;
}

export interface TenantPage {
  tenants: TenantListRow[];
  nextCursor: string | null;
}

export interface TenantFilters {
  state: TenantStateFilter | null;
  plan: string | null;
}

/** state = a TENANT_STATE_FILTERS value, plan = a plan id; both optional. Null when either is malformed. */
export function parseTenantFilters(params: URLSearchParams): TenantFilters | null {
  const state = params.get('state') || null;
  const plan = params.get('plan') || null;
  if (state !== null && !(TENANT_STATE_FILTERS as readonly string[]).includes(state)) return null;
  if (plan !== null && !PLAN_ID.test(plan)) return null;
  return { state: state as TenantStateFilter | null, plan };
}

export async function listTenants(input: { search: string | null } & PageQuery & Partial<TenantFilters>, now = Date.now()): Promise<TenantPage> {
  const search = input.search?.trim().slice(0, 200) || null;
  const rows = await platformTenants({ search, cursor: input.cursor, limit: input.limit, state: input.state ?? null, plan: input.plan ?? null });
  const closing = rows.filter((row) => row.lifecycleStatus === 'closing').map((row) => row.accountId);
  const ordered = await platformDeletionOrders(closing);
  return {
    tenants: rows.map(withoutCursor).map((row) => ({ ...row, purgeDue: isPurgeDue(row.lifecycleStatus, row.purgeAfter, now),
      deletionOrdered: ordered.has(row.accountId) })),
    nextCursor: nextCursor(rows, rows.map((row) => row.accountId), input.limit),
  };
}

export function isPurgeDue(status: string, purgeAfter: string | null, now = Date.now()): boolean {
  return status === 'closing' && purgeAfter !== null && new Date(purgeAfter).getTime() <= now;
}

export async function getTenant(accountId: string): Promise<PlatformTenantDetail | null> {
  return isUuid(accountId) ? platformTenant(accountId.toLowerCase()) : null;
}
