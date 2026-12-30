// Asking for a message log export (v1.3-n) and listing the recent ones. The route has checked the
// session, the admin role, contacts.export, masking and the rate limit; the plan feature, the range and
// the pending limit are checked here, in the transaction that stores the run.
//
// The run (report_runs, kind 'message_log') and its 'analytics.report' job commit together, before the
// request is acknowledged. The job payload holds the report id only; the run holds ids and enums, never
// the searched phone number. The file is downloaded through /api/analytics/reports/[id]/download.

import { AnalyticsRangeError, parseRange, workspaceTimezone, type RangeInput } from '@/lib/analytics/range';
import { MESSAGE_LOG_KIND } from '@/lib/analytics/report-kinds';
import { MAX_PENDING_REPORTS, REPORT_JOB, ReportError, type ReportActor, type ReportParams, type ReportStatus } from '@/lib/analytics/reports';
import { assertChannelUsable } from '@/lib/analytics/usable-channels';
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { MESSAGE_LOG_EXPORT_TTL_DAYS, MESSAGE_LOG_MAX_DAYS, messageLogEnabled } from './message-log-config';
import { resolvePhoneContactIds } from './message-log';
import type { MessageLogExportParams } from './message-log-export';

export interface MessageLogExportRun {
  id: string;
  status: ReportStatus;
  created_at: string;
  row_count: number | null;
  truncated: boolean;
  expires_at: string;
  include_text: boolean;
}

type Row = Omit<MessageLogExportRun, 'created_at' | 'expires_at'> & { created_at: Date; expires_at: Date };
const toRun = (row: Row): MessageLogExportRun =>
  ({ ...row, created_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString() });

function assertAllowed(actor: ReportActor): void {
  if (!messageLogEnabled() || !hasMinRole(actor.role, 'admin')) throw new ReportError('not_found', 404);
}

export interface MessageLogExportInput extends Omit<MessageLogExportParams, 'contactIds'> {
  range: RangeInput;
  phone: string | null;
}

/** Throws AnalyticsRangeError, ReportError or the plan error. */
export async function requestMessageLogExport(actor: ReportActor, input: MessageLogExportInput): Promise<MessageLogExportRun> {
  assertAllowed(actor);
  return withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'contact_export');
    const timezone = await workspaceTimezone(tx, actor.accountId);
    const range = parseRange(input.range, timezone);
    if (range.days > MESSAGE_LOG_MAX_DAYS) throw new AnalyticsRangeError('Range too long for the message log');
    await assertChannelUsable(tx, actor.accountId, 'whatsapp', input.numberId);
    const log: MessageLogExportParams = {
      channel: input.channel, numberId: input.numberId, source: input.source, status: input.status,
      contactIds: input.phone ? await resolvePhoneContactIds(tx, actor.accountId, input.phone) : null,
      includeText: input.includeText,
    };
    const params: ReportParams = { from: range.startDay, to: range.endDay, timezone, log };
    // The same lock and limit as requestReport: the workspace's reports and exports share one queue.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reports:${actor.accountId}`}, 0))`;
    const pending = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM report_runs
      WHERE account_id=${actor.accountId}::uuid AND status IN ('queued','running')`;
    if ((pending[0]?.n ?? 0) >= MAX_PENDING_REPORTS) throw new ReportError('too_many_pending', 429);
    const [row] = await tx.$queryRaw<Row[]>`INSERT INTO report_runs(account_id,kind,format,params,requested_by,email_requested,expires_at)
      VALUES(${actor.accountId}::uuid,${MESSAGE_LOG_KIND},'csv',${JSON.stringify(params)}::jsonb,${actor.userId}::uuid,false,
        now() + make_interval(days => ${MESSAGE_LOG_EXPORT_TTL_DAYS}::int))
      RETURNING id::text AS id, status, created_at, row_count, truncated, expires_at, ${input.includeText}::boolean AS include_text`;
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${REPORT_JOB},${actor.accountId}::uuid,${JSON.stringify({ reportId: row.id })}::jsonb,${`analytics-report:${row.id}`},3)`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'analytics.message_log_export_requested',${row.id},${JSON.stringify({
        from: params.from, to: params.to, channel: log.channel, source: log.source, status: log.status,
        include_text: log.includeText, phone_filter: input.phone !== null,
      })}::jsonb)`;
    return toRun(row);
  });
}

/** The workspace's five newest exports. */
export async function listMessageLogExports(actor: ReportActor): Promise<MessageLogExportRun[]> {
  assertAllowed(actor);
  const rows = await withTenant(actor, (tx) => tx.$queryRaw<Row[]>`
    SELECT id::text AS id, status, created_at, row_count, truncated, expires_at,
      COALESCE((params->'log'->>'includeText')::boolean, false) AS include_text
    FROM report_runs WHERE account_id=${actor.accountId}::uuid AND kind=${MESSAGE_LOG_KIND}
    ORDER BY created_at DESC, id LIMIT 5`);
  return rows.map(toRun);
}
