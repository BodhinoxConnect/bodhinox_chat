// GET /api/instagram/accounts/{id}/comment-actions/{actionId} — admin (igp-d). The state of one moderation action:
// { id, action, commentId, status: queued|done|failed|unknown, errorCode, resultId }. Reads the database only, never
// Instagram. 403 below admin; 404 not_found (also another workspace's); 429 rate limited; 503 while
// INSTAGRAM_COMMENT_MODERATION_ENABLED is off.

import { NextResponse } from 'next/server';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { getCommentAction } from '@/lib/instagram/comment-moderation';
import { instagramCommentModerationEnabled, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { moderationRouteError } from '../../../../_lib/moderation-error';
import { actorOf, isUuid, NO_STORE } from '../../../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string; actionId: string }> };
/** The page polls once a second, up to 15 times an action, and 30 actions a minute are allowed. */
const POLL_LIMIT = { limit: 450, windowMs: 60_000 };

export async function GET(request: Request, context: Context) {
  if (!instagramConfig() || !instagramCommentModerationEnabled()) return notEnabledResponse();
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'admin')) return instagramErrorResponse('forbidden');
    const { id, actionId } = await context.params;
    if (!isUuid(id) || !isUuid(actionId)) return instagramErrorResponse('not_found');
    const limited = await checkRateLimit(`instagram:modPoll:${session.userId}`, POLL_LIMIT);
    if (!limited.success) return rateLimitResponse(limited);
    return NextResponse.json(await getCommentAction(actorOf(session), id, actionId), { headers: NO_STORE });
  } catch (error) {
    return moderationRouteError(error);
  }
}
