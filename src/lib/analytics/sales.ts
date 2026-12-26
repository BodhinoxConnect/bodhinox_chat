// The "Sales" report (backlog 319, behind SALES_REPORTS_ENABLED), for one pipeline at a time like the board:
//
// - Won, lost, value and win rate: deals CLOSED in the range (closed_at is set by the database), per person who has
//   the deal now. The board's own rules decide status, currency, totals and win rate (pipelines/board.ts,
//   board-summary.ts), so for the same deals the figures are the board's. deals.assigned_to is a profiles.id.
//   Owners and admins get everybody, "unassigned" and one line for people who left; others get their own deals only.
// - Funnel and time in a stage: deals CREATED in the range. A stage counts when the deal was in it, so a stage that
//   was jumped over does not. Time is the total of all stays in the stage, only for deals that left it by a move;
//   deals still there, open or closed, are counted apart.
//
// Stage moves come from the event feed (kept 400 days). A deal whose history is not complete is counted in `unknown`
// and nowhere else. Runs in the caller's tenant transaction (RLS) with explicit account filters. Stage and member
// names and counts only: never a deal's title or customer.
import { Prisma } from '@prisma/client';

import { AuthError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { TenantTransaction } from '@/lib/db/tenant';
import { dealStageMoves, type DealStageMove } from '@/lib/events/store';
import { DATA_RETENTION } from '@/lib/jobs/data-retention';
import { currencyOf, isUuid, statusOf, type BoardView, type CurrencyTotal, type OverviewRow } from '@/lib/pipelines/board';
import { summarizeOverview } from '@/lib/pipelines/board-summary';
import { AnalyticsInputError } from './queries';
import { AnalyticsRangeError, type AnalyticsRange } from './range';

/** More deals created in the range than this: the page asks for a shorter time. */
export const SALES_MAX_DEALS = 20_000;
/** The same for their stage moves (ten per deal). */
export const SALES_MAX_MOVES = 200_000;
/**
 * Stage moves are recorded in every workspace from this instant (the release of the event feed plus some days). Set too
 * late it only counts more deals as not known; set too early it would invent times.
 */
export const STAGE_MOVES_SINCE = '2026-12-01T00:00:00Z';
const DAY_MS = 86_400_000;

export interface ClosedFigures {
  won: number;
  lost: number;
  /** Value of the won deals, one total per currency. Not money received. */
  value: CurrencyTotal[];
  /** Whole percent, as on the board; null without closed deals. */
  winRate: number | null;
}
export interface SalesPerson extends ClosedFigures {
  /** A profile id, "unassigned", or "former" (everybody who left the workspace, together). */
  key: string;
  name: string | null;
}
export interface StageFigures {
  /** A stage id, or "deleted" (all deleted stages together). */
  key: string;
  name: string | null;
  /** Deals that were in the stage: moved + open + closed. */
  reached: number;
  moved: number;
  /** The middle value of the time the `moved` deals spent in the stage. */
  medianSeconds: number | null;
  open: number;
  closed: number;
}
export interface SalesReport {
  pipelines: { id: string; name: string }[];
  pipelineId: string | null;
  /** own: only the member's own closed deals; the stages always cover the whole pipeline. */
  scope: 'all' | 'own';
  closed: ClosedFigures;
  people: SalesPerson[];
  created: number;
  unknown: number;
  stages: StageFigures[];
}

type ClosedRow = Pick<OverviewRow, 'currency' | 'count' | 'total'> & { status: 'won' | 'lost'; owner: string | null; member: boolean; name: string | null };

function figures(rows: ClosedRow[]): ClosedFigures {
  const s = summarizeOverview(rows.map((r) => ({ ...r, stage_id: '', this_month: 0 })));
  return { won: s.wonCount, lost: s.lostCount, value: s.won, winRate: s.winRate };
}

/** Closed rows -> one line per person, most won deals first; unassigned and former people last. */
export function peopleOf(rows: ClosedRow[]): SalesPerson[] {
  const byPerson = new Map<string, ClosedRow[]>();
  for (const row of rows) {
    const key = row.owner === null ? 'unassigned' : row.member ? row.owner : 'former';
    byPerson.set(key, [...(byPerson.get(key) ?? []), row]);
  }
  const last = (key: string) => (key === 'unassigned' ? 1 : key === 'former' ? 2 : 0);
  return [...byPerson].map(([key, own]) => ({ key, name: last(key) ? null : own[0].name, ...figures(own) }))
    .sort((a, b) => last(a.key) - last(b.key) || b.won - a.won || (a.name ?? '').localeCompare(b.name ?? ''));
}

export interface CreatedDeal { id: string; stage_id: string; status: BoardView; created_at: Date; has_contact: boolean }

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

/**
 * The deals' stages from their moves (oldest first per deal). The first stage has no event: it begins when the deal was
 * created and is the first move's "from", or the current stage. Not known: created before `since`, moves that do not
 * follow on each other up to the current stage, a stage that belongs to another pipeline now, or no move and no contact:
 * erasing a contact deletes the moves of its leads, so "never moved" cannot be told from "erased".
 */
export function stageFigures(deals: CreatedDeal[], moves: DealStageMove[], stages: { id: string; name: string }[],
  otherStages: ReadonlySet<string>, since: Date): { stages: StageFigures[]; unknown: number } {
  const byDeal = new Map<string, DealStageMove[]>();
  for (const move of moves) {
    const list = byDeal.get(move.deal_id);
    if (list) list.push(move); else byDeal.set(move.deal_id, [move]);
  }
  const names = new Map(stages.map((s) => [s.id, s.name]));
  const found = new Map([...names.keys(), 'deleted'].map((key) => [key, { seconds: [] as number[], open: 0, closed: 0 }]));
  let unknown = 0;
  for (const deal of deals) {
    const own = byDeal.get(deal.id) ?? [];
    const visited = own.length ? [own[0].from_stage_id, ...own.map((m) => m.to_stage_id)] : [deal.stage_id];
    if (deal.created_at < since || visited.at(-1) !== deal.stage_id || own.some((m, i) => m.from_stage_id !== visited[i])
      || visited.some((id) => id === null || otherStages.has(id)) || (!own.length && !deal.has_contact)) {
      unknown += 1;
      continue;
    }
    const spent = new Map<string, number>();
    let start = deal.created_at.getTime();
    own.forEach((move, i) => {
      const key = names.has(visited[i]!) ? visited[i]! : 'deleted';
      spent.set(key, (spent.get(key) ?? 0) + Math.max(0, move.at.getTime() - start) / 1000);
      start = move.at.getTime();
    });
    // The current stage is not left yet, whatever earlier stays the deal had there.
    const current = found.get(names.has(deal.stage_id) ? deal.stage_id : 'deleted')!;
    current[deal.status === 'open' ? 'open' : 'closed'] += 1;
    spent.delete(deal.stage_id);
    for (const [key, seconds] of spent) found.get(key)!.seconds.push(seconds);
  }
  const rows = [...found].map(([key, f]) => ({
    key, name: names.get(key) ?? null, reached: f.seconds.length + f.open + f.closed,
    moved: f.seconds.length, medianSeconds: median(f.seconds), open: f.open, closed: f.closed,
  }));
  return { stages: rows.filter((r) => r.key !== 'deleted' || r.reached > 0), unknown };
}

export async function salesReport(tx: TenantTransaction, input: {
  accountId: string; userId: string; role: AccountRole; range: AnalyticsRange; pipelineId: string | null;
}, limits = { deals: SALES_MAX_DEALS, moves: SALES_MAX_MOVES }): Promise<SalesReport> {
  const { range } = input;
  if (input.pipelineId !== null && !isUuid(input.pipelineId)) throw new AnalyticsInputError('Invalid pipeline');
  const acc = Prisma.sql`${input.accountId}::uuid`;
  // The board's order, so both start on the same pipeline.
  const pipelines = await tx.$queryRaw<{ id: string; name: string }[]>(Prisma.sql`
    SELECT id::text AS id, name FROM pipelines WHERE account_id=${acc} ORDER BY created_at, id`);
  const pipelineId = input.pipelineId?.toLowerCase() ?? pipelines[0]?.id ?? null;
  const all = hasMinRole(input.role, 'admin');
  const scope = all ? 'all' as const : 'own' as const;
  if (pipelineId === null) return { pipelines, pipelineId, scope, closed: figures([]), people: [], created: 0, unknown: 0, stages: [] };
  if (!pipelines.some((p) => p.id === pipelineId)) throw new AuthError('Not found', 404, 'not_found');

  const inPipeline = Prisma.sql`d.account_id=${acc} AND d.pipeline_id=${pipelineId}::uuid`;
  const within = (column: Prisma.Sql) =>
    Prisma.sql`${column} >= ${range.from.toISOString()}::timestamptz AND ${column} < ${range.to.toISOString()}::timestamptz`;
  const deals = await tx.$queryRaw<CreatedDeal[]>(Prisma.sql`
    SELECT d.id::text AS id, d.stage_id::text AS stage_id, ${statusOf} AS status, d.created_at, d.contact_id IS NOT NULL AS has_contact
    FROM deals d WHERE ${inPipeline} AND ${within(Prisma.sql`d.created_at`)} LIMIT ${limits.deals + 1}`);
  if (deals.length > limits.deals) throw new AnalyticsRangeError('Too many deals for the sales report', 'range_too_long', { pipelines, pipelineId });
  const moves = await dealStageMoves(tx, input.accountId, deals.map((d) => d.id), limits.moves + 1);
  if (moves.length > limits.moves) throw new AnalyticsRangeError('Too many stage moves for the sales report', 'range_too_long', { pipelines, pipelineId });

  const own = all ? Prisma.empty : Prisma.sql`AND d.assigned_to = (SELECT me.id FROM profiles me WHERE me.user_id=${input.userId}::uuid)`;
  const closed = await tx.$queryRaw<ClosedRow[]>(Prisma.sql`
    SELECT d.assigned_to::text AS owner, p.id IS NOT NULL AS member, p.full_name AS name, ${statusOf} AS status,
      ${currencyOf} AS currency, count(*)::int AS count, sum(d.value)::float8 AS total
    FROM deals d LEFT JOIN profiles p ON p.id=d.assigned_to
    WHERE ${inPipeline} AND ${statusOf} IN ('won','lost') AND ${within(Prisma.sql`d.closed_at`)} ${own}
    GROUP BY 1, 2, 3, 4, 5`);
  const stages = await tx.$queryRaw<{ id: string; name: string; here: boolean }[]>(Prisma.sql`
    SELECT s.id::text AS id, s.name, s.pipeline_id=${pipelineId}::uuid AS here
    FROM pipeline_stages s WHERE s.account_id=${acc} ORDER BY s.position, s.created_at, s.id`);
  const since = new Date(Math.max(Date.parse(STAGE_MOVES_SINCE), Date.now() - (DATA_RETENTION.domainEventDays - 1) * DAY_MS));
  return {
    pipelines, pipelineId, scope,
    closed: figures(closed), people: peopleOf(closed),
    created: deals.length,
    ...stageFigures(deals, moves, stages.filter((s) => s.here), new Set(stages.filter((s) => !s.here).map((s) => s.id)), since),
  };
}
