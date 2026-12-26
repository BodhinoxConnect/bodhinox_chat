// Two versions of one flow side by side, and a goal (backlog 316, behind FLOW_REPORTS_ENABLED).
//
// The runs are the ones flowStats (queries.ts) counts: this flow's, started in the range. Each is counted under the version
// it is on now, so the versions and the runs without a version add up to flowStats' figures. A waiting run that was moved to a
// newer version counts there, with the steps it reached before the move.
// - Reached a step: runs with a node_entered event of it, once per run, however often it came back.
// - Goal: runs that reached a step, or that logged one of the workspace's conversion events, and the middle time from the
//   start of the run until the first time. Reaching it after the range counts too, as a run that ends later does.
// Counts, step keys and step types only: never what a customer answered (flow_runs.vars, flow_run_events.payload).
import { Prisma } from '@prisma/client';

import type { TenantTransaction } from '@/lib/db/tenant';
import { AnalyticsInputError, withoutJit, type FlowStats } from './queries';
import type { AnalyticsRange } from './range';

/** The runs of a draft tried on test numbers, and runs from before versions. */
export const NO_VERSION = 'none';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE_KEY_MAX = 200;

export interface FlowVersionFigures extends Omit<FlowStats, 'dropOff'> {
  /** A person replied while the run waited (status paused_by_agent). */
  pausedByAgent: number;
  /** The version's id, or NO_VERSION. */
  id: string;
  version: number | null;
  /** The published version of a flow that is on. */
  live: boolean;
}

export interface FlowReport {
  /** What was asked for, so figures are never shown under another flow or goal. */
  flowId: string;
  /** Every version with runs in the range, the published one, the one before it and the two compared: newest first, without a version last. */
  versions: FlowVersionFigures[];
  /** The one or two compared, in the order they are shown. `steps` and `goal` have one entry for each. */
  compared: string[];
  /** `has`: the step is in the version. `runs`: how many got there. */
  steps: { nodeKey: string; nodeType: string | null; has: boolean[]; runs: number[] }[];
  goal: { key: string; reached: number[]; medianSeconds: (number | null)[] } | null;
  /** The workspace's own conversion events, to choose a goal from. */
  events: { id: string; name: string; archived: boolean }[];
}

export interface FlowReportChoice {
  flowId: string | null;
  /** The two versions to compare (id or NO_VERSION); without the first, the published one and the one before it. */
  first?: string | null;
  second?: string | null;
  /** `step:<node key>` or `event:<conversion event id>`. */
  goal?: string | null;
}

const EVENT_LIMIT = 200;

export async function flowReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange, choice: FlowReportChoice): Promise<FlowReport> {
  const { flowId, first, second, goal } = choice;
  if (!flowId || !UUID.test(flowId)) throw new AnalyticsInputError('Invalid flow');
  const goalStep = goal?.startsWith('step:') ? goal.slice(5) : null;
  const goalEvent = goal?.startsWith('event:') ? goal.slice(6) : null;
  // PostgreSQL takes no NUL character in a text.
  if (goal && !(goalStep && goalStep.length <= NODE_KEY_MAX && !goalStep.includes('\0')) && !(goalEvent && UUID.test(goalEvent))) throw new AnalyticsInputError('Invalid goal');
  await withoutJit(tx);

  const [flow] = await tx.$queryRaw<{ published: string | null; active: boolean }[]>(Prisma.sql`
    SELECT published_version_id::text AS published, status='active' AS active FROM flows WHERE account_id=${accountId}::uuid AND id=${flowId}::uuid`);
  if (!flow) throw new AnalyticsInputError('Invalid flow');
  const all = await tx.$queryRaw<{ id: string; version: number }[]>(Prisma.sql`
    SELECT id::text, version FROM flow_versions WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid ORDER BY version DESC`);
  const [newest, before] = all.slice(Math.max(all.findIndex((v) => v.id === flow.published), 0));
  const picked = first ? [first, second] : [newest?.id ?? NO_VERSION, before?.id ?? (newest ? NO_VERSION : null)];
  const compared = picked.filter((id): id is string => !!id).map((id) => id.toLowerCase());
  // A version of another flow or workspace is not in `all`.
  if (compared.some((id) => id !== NO_VERSION && !all.some((v) => v.id === id)) || new Set(compared).size < compared.length)
    throw new AnalyticsInputError('Invalid version');

  const events = await tx.$queryRaw<FlowReport['events']>(Prisma.sql`
    SELECT id::text, name, archived_at IS NOT NULL AS archived FROM conversion_event_types WHERE account_id=${accountId}::uuid
    ORDER BY id::text IS NOT DISTINCT FROM ${goalEvent?.toLowerCase() ?? null} DESC, archived_at IS NOT NULL, lower(name) LIMIT ${EVENT_LIMIT}`);
  if (goalEvent && events[0]?.id !== goalEvent.toLowerCase()) throw new AnalyticsInputError('Invalid goal');

  // One statement, so the parts are read at one moment and fit each other while runs go on.
  const reachedGoal = goalStep
    ? Prisma.sql`SELECT version, at - started_at AS took FROM entered WHERE node_key=${goalStep}`
    : goalEvent
      ? Prisma.sql`SELECT p.version, min(l.occurred_at) - p.started_at AS took FROM picked p
          JOIN conversion_event_log l ON l.account_id=${accountId}::uuid AND l.flow_run_id=p.id AND l.event_type_id=${goalEvent}::uuid
          GROUP BY p.id, p.version, p.started_at`
      : Prisma.sql`SELECT NULL::text AS version, NULL::interval AS took WHERE false`;
  type Outcomes = Omit<FlowVersionFigures, 'version' | 'live'>;
  const [data] = await tx.$queryRaw<{ outcomes: Outcomes[]; steps: { version: string; nodeKey: string; runs: number }[];
    goals: { version: string; reached: number; median: number }[] }[]>(Prisma.sql`
    WITH runs AS MATERIALIZED (
      SELECT id, COALESCE(flow_version_id::text, ${NO_VERSION}) AS version, status, started_at FROM flow_runs
      WHERE account_id=${accountId}::uuid AND started_at >= ${range.from.toISOString()}::timestamptz
        AND started_at < ${range.to.toISOString()}::timestamptz AND flow_id=${flowId}::uuid
    ), picked AS (
      SELECT id, version, started_at FROM runs WHERE version = ANY(${compared}::text[])
    ), entered AS MATERIALIZED (
      SELECT p.version, p.started_at, e.node_key, min(e.created_at) AS at FROM picked p
      JOIN flow_run_events e ON e.account_id=${accountId}::uuid AND e.flow_run_id=p.id
      WHERE e.event_type='node_entered' AND e.node_key IS NOT NULL
      GROUP BY p.id, p.version, p.started_at, e.node_key
    ), reached AS (${reachedGoal})
    SELECT
      COALESCE((SELECT json_agg(o) FROM (SELECT version AS id, count(*) AS started,
        count(*) FILTER (WHERE status='completed') AS completed, count(*) FILTER (WHERE status='handed_off') AS "handedOff",
        count(*) FILTER (WHERE status='timed_out') AS "timedOut", count(*) FILTER (WHERE status='paused_by_agent') AS "pausedByAgent",
        count(*) FILTER (WHERE status='failed') AS failed,
        count(*) FILTER (WHERE status='cancelled') AS cancelled, count(*) FILTER (WHERE status='active') AS active
        FROM runs GROUP BY version) o), '[]'::json) AS outcomes,
      COALESCE((SELECT json_agg(s) FROM (SELECT version, node_key AS "nodeKey", count(*) AS runs FROM entered GROUP BY version, node_key) s), '[]'::json) AS steps,
      COALESCE((SELECT json_agg(g) FROM (SELECT version, count(*) AS reached,
        round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM took)))::numeric) AS median
        FROM reached GROUP BY version) g), '[]'::json) AS goals`);

  const outcomes = new Map(data.outcomes.map((o) => [o.id, o]));
  // Nothing was chosen and there is only one version: runs without a version stand beside it when there are any.
  if (!first && compared[1] === NO_VERSION && !outcomes.has(NO_VERSION)) compared.pop();

  // What each compared version is made of: its own copy, or the present draft for runs without a version.
  const nodes = await tx.$queryRaw<{ version: string; nodeKey: string; nodeType: string }[]>(Prisma.sql`
    SELECT version, "nodeKey", "nodeType" FROM (
      SELECT v.id::text AS version, x.node->>'node_key' AS "nodeKey", x.node->>'node_type' AS "nodeType", x.place
      FROM flow_versions v CROSS JOIN LATERAL jsonb_array_elements(v.nodes) WITH ORDINALITY AS x(node, place)
      WHERE v.account_id=${accountId}::uuid AND v.flow_id=${flowId}::uuid AND v.id::text = ANY(${compared}::text[])
      UNION ALL
      SELECT ${NO_VERSION}, node_key, node_type, row_number() OVER (ORDER BY created_at, node_key) FROM flow_nodes
      WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid AND ${NO_VERSION} = ANY(${compared}::text[])
    ) n ORDER BY array_position(${compared}::text[], version), place`);

  const none: Outcomes = { id: NO_VERSION, started: 0, completed: 0, handedOff: 0, timedOut: 0, pausedByAgent: 0, failed: 0, cancelled: 0, active: 0 };
  const shown = new Set([...outcomes.keys(), ...compared, ...[newest, before].flatMap((v) => v?.id ?? [])]);
  const versions = [...all, { id: NO_VERSION, version: null }].filter((v) => shown.has(v.id))
    .map((v) => ({ ...none, ...outcomes.get(v.id), id: v.id, version: v.version, live: flow.active && v.id === flow.published }));

  const runsAt = new Map(data.steps.map((s) => [`${s.version} ${s.nodeKey}`, s.runs]));
  const has = new Set(nodes.map((n) => `${n.version} ${n.nodeKey}`));
  const share = (runs: number[]) => Math.max(...runs.map((r, i) => r / Math.max(1, outcomes.get(compared[i])?.started ?? 0)));
  // A step that is in neither version was reached before the run was moved, or was in the draft then.
  const steps = [...new Set([...nodes, ...data.steps].map((n) => n.nodeKey))].map((nodeKey) => ({
    nodeKey, nodeType: nodes.find((n) => n.nodeKey === nodeKey)?.nodeType ?? null,
    has: compared.map((id) => has.has(`${id} ${nodeKey}`)), runs: compared.map((id) => runsAt.get(`${id} ${nodeKey}`) ?? 0),
  })).sort((a, b) => share(b.runs) - share(a.runs));

  const goals = compared.map((id) => data.goals.find((g) => g.version === id));
  return { flowId, versions, compared, steps, events, goal: goal ? { key: goal.replace(/^event:.*/, (key) => key.toLowerCase()), reached: goals.map((g) => g?.reached ?? 0), medianSeconds: goals.map((g) => g?.median ?? null) } : null };
}
