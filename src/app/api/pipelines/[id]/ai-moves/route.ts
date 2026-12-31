// GET /api/pipelines/{id}/ai-moves (any member) — the deal steps the AI may take in this pipeline (v3.4-d):
//   200 { available, moves: [{ from_stage_id, to_stage_id, when }] }; 404 not_found (no such pipeline here).
//   available: AI_DEAL_STAGES_ENABLED is on. Off, `moves` still lists what is stored, but nothing uses it and PUT is 404.
// PUT (admins and owners, 'ai.settings') — exactly { moves: [...] }, the whole list in its order: at most 20, at most 6 from one stage, each
//   step once, both stages of this pipeline and different, `when` 1 to 160 characters on one line. Replaces the stored list; audited as
//   'ai.deal_moves_updated' without the texts. 200 as GET; 400 invalid; 404 not_found; 429. Session, Origin and CSRF are enforced by the proxy.
import { NextResponse } from 'next/server';

import { aiDealStagesEnabled } from '@/lib/ai/crm-reply-flags';
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { withTenant } from '@/lib/db/tenant';
import { parseDealMoves, readDealMoves, saveDealMoves } from '@/lib/pipelines/ai-moves';
import { BoardError, boardErrorResponse } from '@/lib/pipelines/board';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: Context) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await context.params;
    const moves = await withTenant(tenantOf(ctx), (tx) => readDealMoves(tx, ctx.accountId, id));
    return NextResponse.json({ available: aiDealStagesEnabled(), moves }, { headers: NO_STORE });
  } catch (error) {
    return boardErrorResponse(error);
  }
}

export async function PUT(request: Request, context: Context) {
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    if (!aiDealStagesEnabled()) throw new BoardError('not_found', 404);
    const limit = await checkRateLimit(`ai-deal-moves:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    const moves = parseDealMoves(await request.json().catch(() => null));
    if (!moves) throw new BoardError('invalid', 400);
    const saved = await withTenant(tenantOf(ctx), async (tx) => {
      await saveDealMoves(tx, { accountId: ctx.accountId, userId: ctx.userId }, id, moves);
      return readDealMoves(tx, ctx.accountId, id);
    });
    return NextResponse.json({ available: true, moves: saved }, { headers: NO_STORE });
  } catch (error) {
    return boardErrorResponse(error);
  }
}
