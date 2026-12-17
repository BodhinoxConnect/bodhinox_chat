// Shared request handling for /api/ai/assist/rewrite/prompts routes: an admin with 'ai.settings' while
// AI_REWRITE_ENABLED is on (404 otherwise), inside the admin rate limit for changes.

import { NextResponse } from 'next/server';
import { requireRole, type AccountContext } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { NO_STORE } from './http';
import { aiRewriteEnabled } from './rewrite-flag';

const STATUS = { invalid: 400, not_found: 404, limit: 409, conflict: 409 } as const;

export const promptError = (code: keyof typeof STATUS) =>
  NextResponse.json({ error: code, code }, { status: STATUS[code], headers: NO_STORE });

/** The caller, or a ready response (switch off, rate limited). Throws auth errors for toErrorResponse. */
export async function rewriteAdmin(opts: { write: boolean }): Promise<{ ctx: AccountContext } | { response: NextResponse }> {
  const ctx = await requireRole('admin');
  await requirePermission(tenantOf(ctx), 'ai.settings');
  if (!aiRewriteEnabled()) return { response: promptError('not_found') };
  if (opts.write) {
    const limit = await checkRateLimit(`ai-settings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return { response: rateLimitResponse(limit) };
  }
  return { ctx };
}
