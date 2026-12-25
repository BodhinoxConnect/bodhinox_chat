// Step drill-down for the flow builder's metrics (V1 P3 row 9).
//
// GET /api/flows/[id]/node-stats/[nodeKey] answers "which runs stopped at this
// step, and why" over a date range: counts by status and end reason, plus the
// ids of the newest stopped runs (the runs page opens each one). While
// FLOW_SEND_FAILURE_PATH_ENABLED is on (v1.3-f) it also counts, by reason code,
// how often the step's send failed and the run took its Failed path. Counts and
// run ids only: no contact, conversation, message or variable data. Every read
// runs inside withTenant and filters on account_id, so another workspace's flow
// reads as missing.
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { flowSendFailurePathEnabled } from './send-failure-flag';
import { SEND_FAILURE_PATH_REASON } from './send-failure-port';
import { STOPPED_RUN_STATUSES, isUuid } from './versions';

/** Node keys as the builder writes them (validate.ts / dry-run.ts). */
export const NODE_KEY = /^[A-Za-z0-9_-]{1,100}$/;
export const DEFAULT_RANGE_DAYS = 30;
export const MAX_RANGE_DAYS = 90;
/** Newest stopped runs returned with the counts. */
export const STOPPED_RUNS_LIMIT = 50;

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2}))?$/;
/** End reasons are fixed engine codes; anything else is reported as "other" so free text never leaves the database. */
const REASON = /^[a-z0-9_]{1,64}$/;

export interface StatsRange { from: Date; to: Date }

/**
 * ?from=&to= (ISO date or date-time). Defaults to the last 30 days ending now;
 * a range must be ordered and at most 90 days long. Null when invalid.
 */
export function parseStatsRange(params: URLSearchParams, now: Date = new Date()): StatsRange | null {
  const read = (name: string): Date | null | undefined => {
    const raw = params.get(name);
    if (raw === null || raw === '') return undefined;
    if (!DATE.test(raw)) return null;
    const at = new Date(raw);
    return Number.isNaN(at.getTime()) ? null : at;
  };
  const from = read('from');
  const to = read('to');
  if (from === null || to === null) return null;
  const end = to ?? now;
  const start = from ?? new Date(end.getTime() - DEFAULT_RANGE_DAYS * DAY_MS);
  if (start.getTime() >= end.getTime()) return null;
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * DAY_MS) return null;
  return { from: start, to: end };
}

export interface NodeStops {
  node_key: string;
  from: string;
  to: string;
  stopped: number;
  reasons: Array<{ status: string; reason: string; count: number }>;
  runs: Array<{ id: string; status: string; reason: string; ended_at: string }>;
  /** v1.3-f, only while the switch is on: sends that took the Failed path, by reason code. */
  failure_path?: Array<{ code: string; count: number }>;
}

export const safeReason = (reason: string | null): string => (reason && REASON.test(reason) ? reason : 'other');

/** Runs of this workspace's flow that stopped at `nodeKey` within the range. Null when the flow is not this workspace's. */
export async function readNodeStops(tx: TenantTransaction, accountId: string, flowId: string, nodeKey: string,
  range: StatsRange): Promise<NodeStops | null> {
  if (!isUuid(flowId) || !NODE_KEY.test(nodeKey)) return null;
  const [flow] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id::text FROM flows
    WHERE account_id=${accountId}::uuid AND id=${flowId}::uuid`);
  if (!flow) return null;
  const statuses = [...STOPPED_RUN_STATUSES];
  const where = Prisma.sql`account_id=${accountId}::uuid AND flow_id=${flowId}::uuid AND current_node_key=${nodeKey}
    AND status = ANY(${statuses}::text[]) AND ended_at >= ${range.from} AND ended_at < ${range.to}`;
  const grouped = await tx.$queryRaw<{ status: string; end_reason: string | null; n: number }[]>(Prisma.sql`
    SELECT status, end_reason, count(*)::int AS n FROM flow_runs WHERE ${where}
    GROUP BY status, end_reason ORDER BY n DESC, status, end_reason LIMIT 200`);
  const runs = await tx.$queryRaw<{ id: string; status: string; end_reason: string | null; ended_at: Date }[]>(Prisma.sql`
    SELECT id::text, status, end_reason, ended_at FROM flow_runs WHERE ${where}
    ORDER BY ended_at DESC, id DESC LIMIT ${STOPPED_RUNS_LIMIT}`);

  // Two raw reasons can fold into "other": merge them so each (status, reason) appears once.
  const merged = new Map<string, { status: string; reason: string; count: number }>();
  for (const row of grouped) {
    const reason = safeReason(row.end_reason);
    const key = `${row.status}\u0000${reason}`;
    const entry = merged.get(key) ?? { status: row.status, reason, count: 0 };
    entry.count += row.n;
    merged.set(key, entry);
  }
  const reasons = [...merged.values()].sort((a, b) => b.count - a.count);
  const failurePath = flowSendFailurePathEnabled() ? await readFailurePath(tx, accountId, flowId, nodeKey, range) : undefined;
  return {
    node_key: nodeKey,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    stopped: reasons.reduce((sum, r) => sum + r.count, 0),
    reasons,
    runs: runs.map((r) => ({ id: r.id, status: r.status, reason: safeReason(r.end_reason), ended_at: new Date(r.ended_at).toISOString() })),
    ...(failurePath ? { failure_path: failurePath } : {}),
  };
}

/** How often the step's send was refused and the run went on at its Failed path, by reason code. */
async function readFailurePath(tx: TenantTransaction, accountId: string, flowId: string, nodeKey: string,
  range: StatsRange): Promise<Array<{ code: string; count: number }>> {
  const rows = await tx.$queryRaw<{ code: string | null; n: number }[]>(Prisma.sql`
    SELECT e.payload->>'code' AS code, count(*)::int AS n
    FROM flow_run_events e JOIN flow_runs r ON r.account_id=e.account_id AND r.id=e.flow_run_id
    WHERE e.account_id=${accountId}::uuid AND r.account_id=${accountId}::uuid AND r.flow_id=${flowId}::uuid
      AND e.node_key=${nodeKey} AND e.event_type='error' AND e.payload->>'reason'=${SEND_FAILURE_PATH_REASON}
      AND e.created_at >= ${range.from} AND e.created_at < ${range.to}
    GROUP BY 1 ORDER BY n DESC, code LIMIT 20`);
  return rows.map((row) => ({ code: safeReason(row.code), count: row.n }));
}
