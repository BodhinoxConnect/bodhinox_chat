/**
 * The stored automation health result as a member reads it, and the strict body of an Explain request (v1.5-k).
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { ITEM_KINDS, type Explanations, type HealthFinding, type HealthRun, type ItemFilter } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The workspace's latest run, with the explanations of one language only. Null before the first scan. */
export async function readLatestRun(tx: TenantTransaction, accountId: string, locale: string): Promise<HealthRun | null> {
  const [row] = await tx.$queryRaw<{ id: string; scanned_at: Date; findings: HealthFinding[]; truncated: boolean; failed_signals: string[]; explanations: Explanations }[]>`
    SELECT id::text AS id, scanned_at, findings, truncated, failed_signals, COALESCE(explanations->${locale}::text, '{}'::jsonb) AS explanations
    FROM automation_health_runs WHERE account_id=${accountId}::uuid ORDER BY day DESC LIMIT 1`;
  return row ? { ...row, scanned_at: row.scanned_at.toISOString() } : null;
}

const onlyKeys = (value: object, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** { run_id, item?: { kind, id } }, nothing else; null when it is not that. */
export function parseExplainBody(body: unknown): { runId: string; item: ItemFilter | null } | null {
  if (!isObject(body) || !onlyKeys(body, ['run_id', 'item']) || typeof body.run_id !== 'string' || !UUID.test(body.run_id)) return null;
  if (body.item === undefined) return { runId: body.run_id, item: null };
  const { item } = body;
  if (!isObject(item) || !onlyKeys(item, ['kind', 'id']) || typeof item.id !== 'string' || !UUID.test(item.id)) return null;
  const kind = ITEM_KINDS.find((known) => known === item.kind);
  return kind ? { runId: body.run_id, item: { kind, id: item.id } } : null;
}
