// PUT /api/conversations/{id}/auto-translate (v3.4-c) — { auto_translate: true | false | null }, null follows the workspace.
//   Agents and above with 'ai.assist' who can see the chat. It counts from the next message; nothing is translated afterwards.
//   200 { auto_translate, active } (active: what applies with the workspace's setting counted in); 400 invalid_request; 401;
//   403 forbidden (viewer, or a failed Origin/CSRF check); 404 while AI_AUTO_TRANSLATE_ENABLED is off, and for a chat that does not
//   exist or is not theirs; 429. Origin/CSRF is checked here as well as in src/proxy.ts.

import { NextResponse } from 'next/server';

import { autoTranslateEnabled } from '@/lib/ai/auto-translate-flag';
import { setChatAutoTranslate, wantsTranslation } from '@/lib/ai/auto-translate';
import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { readAiSettings } from '@/lib/ai/settings';
import { toErrorResponse } from '@/lib/auth/account';
import { can } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };
const answer = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });

export async function PUT(request: Request, context: Context) {
  if (!autoTranslateEnabled()) return answer(404, { error: 'not_found' });
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'agent')) return answer(403, { error: 'forbidden' });
    const limit = await checkRateLimit(`autoTranslate:${session.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    const body = (await request.json().catch(() => null)) as { auto_translate?: unknown } | null;
    const value = body?.auto_translate;
    if (!UUID.test(id) || (typeof value !== 'boolean' && value !== null)) return answer(400, { error: 'invalid_request' });
    const { accountId, userId, role } = session;
    const result = await withTenant({ accountId, userId, role }, async (tx) => {
      if (!await can(tx, { accountId, role }, 'ai.assist')) return 'forbidden';
      if (!await setChatAutoTranslate(tx, accountId, id, value)) return 'not_found';
      return { auto_translate: value, active: wantsTranslation(value, await readAiSettings(tx, accountId)) };
    });
    if (result === 'forbidden') return answer(403, { error: 'forbidden' });
    return result === 'not_found' ? answer(404, { error: 'not_found' }) : answer(200, result);
  } catch (error) {
    return toErrorResponse(error);
  }
}
