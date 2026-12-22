// The 'ticket_summary' report (v2.2-e): customer tickets opened, solved and gone overdue per local day, and how long
// solving took. Behind CUSTOMER_TICKETS_ENABLED, checked in the report library. Counts and times only: never a subject, a
// contact or a chat. It counts every ticket whatever the chat visibility, so only admins see it (KIND_MIN_ROLE).
//
// opened: by created_at. solved: by solved_at, tickets that are solved or closed now (reopening clears it). became overdue: by
// overdue_marked_at (moving the due date clears it). Hours to solve: created to solved, for the tickets solved that day.
import type { TenantTransaction } from '@/lib/db/tenant';
import type { AnalyticsRange } from './range';

export interface TicketSummaryRow {
  day: string;
  opened: number;
  solved: number;
  becameOverdue: number;
  /** One decimal; null when nothing was solved that day. */
  avgHoursToSolve: number | null;
}

/** Runs in the caller's tenant transaction. Every local day of the range has a row. */
export async function ticketSummaryRows(tx: TenantTransaction, accountId: string, range: AnalyticsRange, limit: number): Promise<TicketSummaryRow[]> {
  const from = range.from.toISOString(), to = range.to.toISOString(), tz = range.timezone;
  return tx.$queryRaw<TicketSummaryRow[]>`
    WITH happened AS (
      SELECT (created_at AT TIME ZONE ${tz})::date AS day, 'opened' AS what, NULL::numeric AS hours FROM tickets
      WHERE account_id=${accountId}::uuid AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
      UNION ALL
      SELECT (solved_at AT TIME ZONE ${tz})::date, 'solved', (EXTRACT(EPOCH FROM solved_at - created_at) / 3600)::numeric FROM tickets
      WHERE account_id=${accountId}::uuid AND solved_at >= ${from}::timestamptz AND solved_at < ${to}::timestamptz
      UNION ALL
      SELECT (overdue_marked_at AT TIME ZONE ${tz})::date, 'overdue', NULL FROM tickets
      WHERE account_id=${accountId}::uuid AND overdue_marked_at >= ${from}::timestamptz AND overdue_marked_at < ${to}::timestamptz
    )
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
      (count(*) FILTER (WHERE h.what='opened'))::int AS opened,
      (count(*) FILTER (WHERE h.what='solved'))::int AS solved,
      (count(*) FILTER (WHERE h.what='overdue'))::int AS "becameOverdue",
      round(avg(h.hours), 1)::float8 AS "avgHoursToSolve"
    FROM generate_series(${range.startDay}::date, ${range.endDay}::date, interval '1 day') d(day)
    LEFT JOIN happened h ON h.day = d.day::date
    GROUP BY d.day ORDER BY d.day LIMIT ${limit}`;
}
