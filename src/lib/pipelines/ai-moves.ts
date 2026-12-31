// The deal steps the AI may take in one pipeline (ai_deal_moves, v3.4-d): read by any member, replaced by an admin. Every query runs in the
// member's own tenant transaction; the keys of the table keep both stages in this workspace and in this pipeline. src/lib/ai/deal-moves.ts
// uses them.
import { DEAL_MOVES_PER_STAGE, MAX_DEAL_MOVE_WHEN, MAX_DEAL_MOVES, type DealMoveRule } from '@/lib/ai/deal-moves-contract';
import type { TenantTransaction } from '@/lib/db/tenant';
import { auditTx } from '@/lib/payments/ledger';
import { BoardError, isUuid } from './board';

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Validates a PUT body, exactly { moves: [{ from_stage_id, to_stage_id, when }] }; null when anything is off. Pure. */
export function parseDealMoves(body: unknown): DealMoveRule[] | null {
  if (!isObject(body) || !onlyKeys(body, ['moves']) || !Array.isArray(body.moves) || body.moves.length > MAX_DEAL_MOVES) return null;
  const moves: DealMoveRule[] = [];
  const steps = new Set<string>();
  const perStage = new Map<string, number>();
  for (const move of body.moves) {
    if (!isObject(move) || !onlyKeys(move, ['from_stage_id', 'to_stage_id', 'when'])) return null;
    const { from_stage_id, to_stage_id, when } = move;
    if (typeof from_stage_id !== 'string' || typeof to_stage_id !== 'string' || typeof when !== 'string') return null;
    const from = from_stage_id.toLowerCase(), to = to_stage_id.toLowerCase();
    if (!isUuid(from) || !isUuid(to) || from === to || steps.has(`${from}:${to}`)) return null;
    // One line: a line break or another control character is refused, not folded.
    if (/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(when)) return null;
    const text = when.replace(/\s+/g, ' ').trim();
    if (!text || [...text].length > MAX_DEAL_MOVE_WHEN) return null;
    const count = (perStage.get(from) ?? 0) + 1;
    if (count > DEAL_MOVES_PER_STAGE) return null;
    perStage.set(from, count);
    steps.add(`${from}:${to}`);
    moves.push({ from_stage_id: from, to_stage_id: to, when: text });
  }
  return moves;
}

/** The pipeline's steps in their order; 404 for a pipeline that is not in this workspace. */
export async function readDealMoves(tx: TenantTransaction, accountId: string, pipelineId: string): Promise<DealMoveRule[]> {
  const [pipeline] = isUuid(pipelineId) ? await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM pipelines WHERE account_id=${accountId}::uuid AND id=${pipelineId}::uuid` : [];
  if (!pipeline) throw new BoardError('not_found', 404);
  return tx.$queryRaw<DealMoveRule[]>`SELECT from_stage_id::text AS from_stage_id, to_stage_id::text AS to_stage_id, when_text AS "when" FROM ai_deal_moves
    WHERE account_id=${accountId}::uuid AND pipeline_id=${pipelineId}::uuid ORDER BY created_at, id LIMIT ${MAX_DEAL_MOVES}`;
}

/** Replaces the pipeline's steps, as the admin (RLS), with one audit row without the texts. 400 for a stage that is not in this pipeline. */
export async function saveDealMoves(tx: TenantTransaction, by: { accountId: string; userId: string }, pipelineId: string, moves: readonly DealMoveRule[]): Promise<void> {
  const { accountId, userId } = by;
  // Two admins saving at once: the later save waits and replaces the whole list.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-deal-moves:${accountId}:${pipelineId}`}, 0))`;
  await readDealMoves(tx, accountId, pipelineId);
  const stages = new Set((await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM pipeline_stages
    WHERE account_id=${accountId}::uuid AND pipeline_id=${pipelineId}::uuid`).map((stage) => stage.id));
  if (moves.some((move) => !stages.has(move.from_stage_id) || !stages.has(move.to_stage_id))) throw new BoardError('invalid', 400);
  await tx.$executeRaw`DELETE FROM ai_deal_moves WHERE account_id=${accountId}::uuid AND pipeline_id=${pipelineId}::uuid`;
  for (const move of moves)
    // clock_timestamp: each row later than the one before it, which is the order of the list.
    await tx.$executeRaw`INSERT INTO ai_deal_moves(account_id, pipeline_id, from_stage_id, to_stage_id, when_text, created_by, created_at)
      VALUES(${accountId}::uuid, ${pipelineId}::uuid, ${move.from_stage_id}::uuid, ${move.to_stage_id}::uuid, ${move.when}, ${userId}::uuid, clock_timestamp())`;
  await auditTx(tx, accountId, userId, 'ai.deal_moves_updated', pipelineId, { moves: moves.length });
}
