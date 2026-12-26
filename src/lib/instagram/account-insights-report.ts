// v2.4-h: Instagram › Insights › Account report (GET /api/analytics/instagram-account). Counts only, from
// instagram_insights_daily (written by the daily job in account-insights.ts) for one Instagram account of the
// workspace: the chosen one, else the oldest connected one the member may use. analyticsReport adds the range. Every query names the workspace's account_id and runs
// under RLS, so another workspace's Instagram account id matches nothing and gives status 'none', never an error.
import { Prisma } from '@prisma/client';
import { channelUsableSql } from '@/lib/analytics/usable-channels';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { AnalyticsRange } from '@/lib/analytics/range';
import type { AudienceBreakdown } from './account-insights';

/** Entries per audience list shown. */
const AUDIENCE_TOP = 10;
/** Meta shows follower figures and the audience from this many followers. */
export const INSIGHTS_MIN_FOLLOWERS = 100;

export interface AccountInsightsPoint { day: string; followersTotal: number | null; newFollowers: number | null; reach: number | null }
/** share: whole percent of every entry Meta gave for that breakdown (not only the top ones shown). */
export interface AudienceEntry { key: string; value: number; share: number }

export interface AccountInsightsReport {
  account: { id: string; username: string | null } | null;
  /** 'no_access': the workspace has connected accounts, none of them for this member. */
  status: 'ok' | 'no_permission' | 'none' | 'no_access';
  followersNow: number | null;
  followersChange: number | null;
  series: AccountInsightsPoint[];
  audience: ({ day: string } & Record<AudienceBreakdown, AudienceEntry[]>) | null;
  smallAccount: boolean;
}

interface DailyRow { day: string; status: string; followers_total: number | null; new_followers: number | null; reach: number | null }

function topEntries(value: unknown): AudienceEntry[] {
  if (!Array.isArray(value)) return [];
  const entries = value.filter((entry): entry is { k: string; v: number } => !!entry && typeof entry === 'object'
    && typeof (entry as { k?: unknown }).k === 'string' && Number.isSafeInteger((entry as { v?: unknown }).v)
    && (entry as { v: number }).v >= 0);
  const total = entries.reduce((sum, entry) => sum + entry.v, 0);
  return entries
    .map((entry) => ({ key: entry.k, value: entry.v, share: total > 0 ? Math.round((entry.v / total) * 100) : 0 }))
    .sort((a, b) => b.value - a.value)
    .slice(0, AUDIENCE_TOP);
}

export async function accountInsightsReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange,
  instagramAccountId: string | null): Promise<AccountInsightsReport> {
  const empty: AccountInsightsReport = {
    account: null, status: 'none', followersNow: null, followersChange: null, series: [],
    audience: null, smallAccount: false,
  };
  const accounts = instagramAccountId
    ? await tx.$queryRaw<{ id: string; username: string | null }[]>`
        SELECT id::text AS id, username FROM instagram_accounts
        WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid LIMIT 1`
    : await tx.$queryRaw<{ id: string; username: string | null }[]>`
        SELECT id::text AS id, username FROM instagram_accounts
        WHERE account_id=${accountId}::uuid AND status<>'disconnected'
          AND ${channelUsableSql(accountId, 'instagram', Prisma.sql`instagram_accounts.id`)} ORDER BY created_at, id LIMIT 1`;
  const account = accounts[0];
  if (!account) {
    if (instagramAccountId) return empty;
    const [others] = await tx.$queryRaw<{ found: boolean }[]>`SELECT EXISTS (SELECT 1 FROM instagram_accounts
      WHERE account_id=${accountId}::uuid AND status<>'disconnected') AS found`;
    return others?.found ? { ...empty, status: 'no_access' } : empty;
  }
  const rows = await tx.$queryRaw<DailyRow[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, status, followers_total, new_followers, reach FROM instagram_insights_daily
    WHERE account_id=${accountId}::uuid AND instagram_account_id=${account.id}::uuid
      AND day BETWEEN ${range.startDay}::date AND ${range.endDay}::date
    ORDER BY day`;
  const [latestAudience] = await tx.$queryRaw<{ day: string; audience: unknown }[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, audience FROM instagram_insights_daily
    WHERE account_id=${accountId}::uuid AND instagram_account_id=${account.id}::uuid
      AND day <= ${range.endDay}::date AND audience IS NOT NULL
    ORDER BY day DESC LIMIT 1`;
  const series = rows.map((row) => ({
    day: row.day, followersTotal: row.followers_total, newFollowers: row.new_followers, reach: row.reach,
  }));
  const totals = series.map((point) => point.followersTotal).filter((value): value is number => value !== null);
  const followersNow = totals.at(-1) ?? null;
  const audienceRecord = latestAudience?.audience && typeof latestAudience.audience === 'object'
    ? latestAudience.audience as Record<string, unknown> : null;
  return {
    ...empty,
    account: { id: account.id, username: account.username },
    status: rows.length === 0 ? 'none' : rows.at(-1)!.status === 'no_permission' ? 'no_permission' : 'ok',
    followersNow,
    followersChange: totals.length >= 2 ? followersNow! - totals[0] : null,
    series,
    audience: audienceRecord ? {
      day: latestAudience.day, age: topEntries(audienceRecord.age), gender: topEntries(audienceRecord.gender),
      city: topEntries(audienceRecord.city),
    } : null,
    smallAccount: followersNow !== null && followersNow < INSIGHTS_MIN_FOLLOWERS,
  };
}
