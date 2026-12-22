// What each source of the custom charts implements. A source runs inside the
// request's tenant transaction, names account_id in every statement, uses bound
// values only, and returns counts, amounts, durations and workspace names:
// never message text, contact names or phone numbers.

import { Prisma } from '@prisma/client';
import type { AccountRole } from '@/lib/auth/roles';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { InsightFilters } from '@/lib/analytics/insights';
import type { AnalyticsRange } from '@/lib/analytics/range';
import type { GroupId, MeasureId } from './catalogue';
import type { ExploreFilter } from './types';

export interface SourceQuery {
  tx: TenantTransaction;
  accountId: string;
  role: AccountRole;
  range: AnalyticsRange;
  filters: InsightFilters;
  /** Never 'time': the engine has already turned it into 'clock' (hours of one day), 'day' or 'week'. */
  group: Exclude<GroupId, 'time'> | 'clock';
  split: GroupId | null;
  measures: MeasureId[];
  /** Keep only these keys; every filter has to hold, in the rows and in the totals. Checked by where.ts. */
  where: ExploreFilter[];
}

export interface SourceRow {
  key: string;
  /** With a split: the part. */
  part?: string;
  name?: string;
  /** Asked measures only. */
  values: Partial<Record<MeasureId, number | null>>;
}

export interface SourceResult {
  /** Any order, no zero-filling, no limit on time groups; other groups at most MAX_ROWS + 1 keys, largest first by the first measure. */
  rows: SourceRow[];
  /** Over the whole period and every group (a true median or distinct count, never a sum of rows). */
  totals: Partial<Record<MeasureId, number | null>>;
  /** Money sources: the one currency reported, or null without money. */
  currency?: string | null;
  otherCurrencies?: boolean;
}

export interface ExploreSource {
  /** False when the feature is switched off for this server or workspace. */
  available?: (query: Pick<SourceQuery, 'tx' | 'accountId'>) => Promise<boolean> | boolean;
  run: (query: SourceQuery) => Promise<SourceResult>;
}

export const fromSql = (range: AnalyticsRange) => Prisma.sql`${range.from.toISOString()}::timestamptz`;
export const toSql = (range: AnalyticsRange) => Prisma.sql`${range.to.toISOString()}::timestamptz`;

/** ` AND ...` for the filters, or nothing. `key` is the source's own key expression of a grouping; a row without one is 'none'. */
export function whereSql(where: readonly ExploreFilter[], key: (group: SourceQuery['group']) => Prisma.Sql): Prisma.Sql {
  if (!where.length) return Prisma.empty;
  return Prisma.join(where.map((f) => Prisma.sql` AND COALESCE(${key(f.group as SourceQuery['group'])}, 'none') IN (${Prisma.join(f.keys)})`), '');
}

/** The key of a time or slot group for a timestamptz expression, in the workspace's time zone. Null for any other group. */
export function whenKey(group: SourceQuery['group'], at: Prisma.Sql, range: AnalyticsRange): Prisma.Sql | null {
  return localKey(group, Prisma.sql`(${at} AT TIME ZONE ${range.timezone})`);
}

/** The same for a local date or timestamp expression (a date column has no hours: 'hour' and 'clock' give midnight). */
export function localKey(group: SourceQuery['group'], local: Prisma.Sql): Prisma.Sql | null {
  switch (group) {
    case 'clock': return Prisma.sql`to_char(date_trunc('hour', ${local}), 'YYYY-MM-DD"T"HH24')`;
    case 'day': return Prisma.sql`to_char(${local}, 'YYYY-MM-DD')`;
    case 'week': return Prisma.sql`to_char(date_trunc('week', ${local}), 'YYYY-MM-DD')`;
    case 'month': return Prisma.sql`to_char(date_trunc('month', ${local}), 'YYYY-MM-DD')`;
    case 'hour': return Prisma.sql`to_char(${local}, 'HH24')`;
    case 'weekday': return Prisma.sql`to_char(${local}, 'ID')`;
    default: return null;
  }
}
