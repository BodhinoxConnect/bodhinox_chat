// S10a: how many people opted in to and out of marketing messages, by day and by how it happened. Server only.
// Counts only, from contact_consent_events (written by the contacts triggers): never a contact id, name or number.
// SMS and privacy consent are left out. A STOP that counts on several channels is written once per channel in one
// transaction, so one person at one instant counts once.
import { addDays, dayCount, localMidnight, workspaceTimezone } from '@/lib/analytics/range';
import { AuthError } from '@/lib/auth/errors';
import { withTenant, type TenantContext } from '@/lib/db/tenant';

export const CONSENT_REPORT_MAX_DAYS = 92;

export interface ConsentReport {
  totals: { opted_in: number; opted_out: number };
  daily: { day: string; opted_in: number; opted_out: number }[];
  by_source: { source: string; count: number }[];
}

const validDay = (day: string | null): day is string =>
  !!day && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) && addDays(day, 0) === day;

/** The first and last day of the report, both included. Pure. */
export function parseConsentReportRange(params: URLSearchParams): { from: string; to: string } {
  const from = params.get('from'), to = params.get('to');
  if (!validDay(from) || !validDay(to) || from > to) throw new AuthError('from and to must be days (YYYY-MM-DD), from not after to', 400, 'invalid_range');
  if (dayCount(from, to) > CONSENT_REPORT_MAX_DAYS) throw new AuthError(`The report covers at most ${CONSENT_REPORT_MAX_DAYS} days`, 400, 'range_too_long');
  return { from, to };
}

/** The report for those days in the workspace's time zone; every day of the range is there, also one with nothing. */
export function loadConsentReport(tenant: TenantContext, { from, to }: { from: string; to: string }): Promise<ConsentReport> {
  return withTenant(tenant, async (tx) => {
    const zone = await workspaceTimezone(tx, tenant.accountId);
    const rows = await tx.$queryRaw<{ day: string; state: 'opted_in' | 'opted_out'; source: string; n: number }[]>`
      SELECT to_char(created_at AT TIME ZONE ${zone}, 'YYYY-MM-DD') AS day, state, source, count(DISTINCT (contact_id, created_at))::int AS n
      FROM contact_consent_events
      WHERE account_id=${tenant.accountId}::uuid AND created_at >= ${localMidnight(from, zone)} AND created_at < ${localMidnight(addDays(to, 1), zone)}
        AND kind='marketing' AND channel<>'sms' AND state IN ('opted_in','opted_out')
      GROUP BY 1, 2, 3`;
    const totals = { opted_in: 0, opted_out: 0 };
    const days = new Map(Array.from({ length: dayCount(from, to) }, (_, i) => [addDays(from, i), { opted_in: 0, opted_out: 0 }]));
    const sources = new Map<string, number>();
    for (const { day, state, source, n } of rows) {
      totals[state] += n;
      const counts = days.get(day);
      if (counts) counts[state] += n;
      sources.set(source, (sources.get(source) ?? 0) + n);
    }
    return {
      totals,
      daily: [...days].map(([day, counts]) => ({ day, ...counts })),
      by_source: [...sources].map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count || a.source.localeCompare(b.source)),
    };
  });
}
