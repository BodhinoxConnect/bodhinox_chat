// GET /api/instagram/accounts/{id}/comments?media_id=<digits>&after=<cursor> — admin (igp-d). A post's comments as
// Instagram has them now, for moderating by hand: { comments, next, commentsEnabled, actions }. Comment text is never
// stored or logged. 400 invalid_request; 403 below admin; 404 not_found (also another workspace's account); 409 token,
// permission or disconnected; 429 rate limited; 502 meta_error; 503 while INSTAGRAM_COMMENT_MODERATION_ENABLED is off.

import { NextResponse } from 'next/server';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { listModerationComments } from '@/lib/instagram/comment-moderation';
import { instagramCommentModerationEnabled, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { moderationRouteError } from '../../../_lib/moderation-error';
import { actorOf, isUuid, NO_STORE } from '../../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };
const READ_LIMIT = { limit: 30, windowMs: 60_000 };

export async function GET(request: Request, context: Context) {
  if (!instagramConfig() || !instagramCommentModerationEnabled()) return notEnabledResponse();
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'admin')) return instagramErrorResponse('forbidden');
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const query = new URL(request.url).searchParams;
    const mediaId = query.get('media_id') ?? '';
    if (!/^\d{1,32}$/.test(mediaId)) return instagramErrorResponse('invalid_request');
    const limited = await checkRateLimit(`instagram:modRead:${session.userId}`, READ_LIMIT);
    if (!limited.success) return rateLimitResponse(limited);
    return NextResponse.json(await listModerationComments(actorOf(session), id, mediaId, query.get('after') ?? undefined), { headers: NO_STORE });
  } catch (error) {
    return moderationRouteError(error);
  }
}
