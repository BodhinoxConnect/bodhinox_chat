// Console data (read-only): owners and their workspaces, and one workspace's
// channels, activity and team. Everything comes from crm_platform_owners /
// crm_platform_owner / crm_platform_tenant_channels / _activity / _members:
// names, emails, dates, statuses, channel metadata and counts. No tokens,
// message text, contacts, orders or revenue.

import type { PlatformOwnerDetail, PlatformOwnerRow, PlatformTenantActivity, PlatformTenantChannels, PlatformTenantMember } from '@/types/platform';
import { platformOwner, platformOwners, platformTenantActivity, platformTenantChannels, platformTenantMembers } from './db';
import { isUuid } from './tenants';

const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface OwnerQuery {
  search: string | null;
  cursor: { at: string; userId: string } | null;
  limit: number;
}

/**
 * search (owner name/email, workspace name/link name, or an exact user/workspace id), cursor = the previous
 * page's nextCursor (`<signed-up at, microseconds>|<user id>`), limit 1..100 (default 50). Null when malformed.
 */
export function parseOwnerQuery(params: URLSearchParams): OwnerQuery | null {
  const rawCursor = params.get('cursor');
  const match = rawCursor ? CURSOR.exec(rawCursor) : null;
  if (rawCursor && (!match || Number.isNaN(new Date(match[1]).getTime()))) return null;
  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  return {
    search: params.get('search')?.trim().slice(0, 200) || null,
    cursor: match ? { at: match[1], userId: match[2].toLowerCase() } : null,
    limit,
  };
}

export interface OwnerPage {
  owners: PlatformOwnerRow[];
  nextCursor: string | null;
}

export async function listOwners(query: OwnerQuery): Promise<OwnerPage> {
  const rows = await platformOwners(query);
  const last = rows.at(-1);
  return {
    owners: rows.map((row) => {
      const owner: PlatformOwnerRow & { cursorAt?: string } = { ...row };
      delete owner.cursorAt;
      return owner;
    }),
    nextCursor: last && rows.length === query.limit ? `${last.cursorAt}|${last.userId}` : null,
  };
}

export async function getOwner(userId: string): Promise<PlatformOwnerDetail | null> {
  return isUuid(userId) ? platformOwner(userId.toLowerCase()) : null;
}

export async function getTenantChannels(accountId: string): Promise<PlatformTenantChannels | null> {
  return isUuid(accountId) ? platformTenantChannels(accountId.toLowerCase()) : null;
}

/** days = 7..90 (default 30); null when malformed. */
export function parseActivityDays(params: URLSearchParams): number | null {
  const raw = params.get('days');
  const days = raw === null ? 30 : Number(raw);
  return Number.isInteger(days) && days >= 7 && days <= 90 ? days : null;
}

export async function getTenantActivity(accountId: string, days: number): Promise<PlatformTenantActivity | null> {
  return isUuid(accountId) ? platformTenantActivity(accountId.toLowerCase(), days) : null;
}

export async function getTenantMembers(accountId: string): Promise<PlatformTenantMember[] | null> {
  return isUuid(accountId) ? platformTenantMembers(accountId.toLowerCase()) : null;
}
