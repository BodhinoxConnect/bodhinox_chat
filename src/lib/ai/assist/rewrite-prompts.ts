// A workspace's saved Polish prompts (ai_rewrite_prompts, v1.3-g): at most ten, written by admins (RLS),
// read by agents. Every function runs inside the caller's withTenant transaction. Changes are audited with
// the prompt id and position only, never its text.

import type { TenantTransaction } from '@/lib/db/tenant';
import { REWRITE_PROMPT_LIMIT, type RewritePromptInput } from './rewrite-rules';

export interface RewritePrompt { id: string; position: number; label: string; instruction: string }
type Ctx = { accountId: string; userId: string };

export function listRewritePrompts(tx: TenantTransaction, accountId: string): Promise<RewritePrompt[]> {
  return tx.$queryRaw<RewritePrompt[]>`SELECT id, position, label, instruction FROM ai_rewrite_prompts
    WHERE account_id=${accountId}::uuid ORDER BY position`;
}

const audit = (tx: TenantTransaction, ctx: Ctx, action: string, row: { id: string; position: number }) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${action}, ${row.id}, ${JSON.stringify({ position: row.position })}::jsonb)`;

/** Saves a prompt in the lowest free place. 'limit' at ten; 'conflict' when a concurrent save took the place. */
export async function createRewritePrompt(
  tx: TenantTransaction, ctx: Ctx, input: RewritePromptInput,
): Promise<{ ok: true; prompt: RewritePrompt } | { ok: false; code: 'limit' | 'conflict' }> {
  const used = new Set((await listRewritePrompts(tx, ctx.accountId)).map((p) => p.position));
  const position = Array.from({ length: REWRITE_PROMPT_LIMIT }, (_, i) => i).find((i) => !used.has(i));
  if (position === undefined) return { ok: false, code: 'limit' };
  const rows = await tx.$queryRaw<RewritePrompt[]>`INSERT INTO ai_rewrite_prompts(account_id, position, label, instruction, updated_by)
    VALUES(${ctx.accountId}::uuid, ${position}::smallint, ${input.label}, ${input.instruction}, ${ctx.userId}::uuid)
    ON CONFLICT (account_id, position) DO NOTHING RETURNING id, position, label, instruction`;
  if (!rows[0]) return { ok: false, code: 'conflict' };
  await audit(tx, ctx, 'ai.rewrite_prompt_created', rows[0]);
  return { ok: true, prompt: rows[0] };
}

/** null: no such prompt in this workspace. */
export async function updateRewritePrompt(tx: TenantTransaction, ctx: Ctx, id: string, input: RewritePromptInput): Promise<RewritePrompt | null> {
  const rows = await tx.$queryRaw<RewritePrompt[]>`UPDATE ai_rewrite_prompts
    SET label=${input.label}, instruction=${input.instruction}, updated_by=${ctx.userId}::uuid
    WHERE id=${id}::uuid AND account_id=${ctx.accountId}::uuid RETURNING id, position, label, instruction`;
  if (!rows[0]) return null;
  await audit(tx, ctx, 'ai.rewrite_prompt_updated', rows[0]);
  return rows[0];
}

/** false: no such prompt in this workspace. */
export async function deleteRewritePrompt(tx: TenantTransaction, ctx: Ctx, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string; position: number }[]>`DELETE FROM ai_rewrite_prompts
    WHERE id=${id}::uuid AND account_id=${ctx.accountId}::uuid RETURNING id, position`;
  if (!rows[0]) return false;
  await audit(tx, ctx, 'ai.rewrite_prompt_deleted', rows[0]);
  return true;
}
