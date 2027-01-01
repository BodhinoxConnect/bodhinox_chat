// /api/instagram/flows/{id}/next-post — any member who can view flows (backlog 270, the line for the next posts).
//   GET  the flow's published "your next post" triggers: 200 { triggers: [{ nextAfter, place, post }] }. `place` is its number in
//        line (from 1), null when it has its post or is not live; `post` is { boundAt, permalink } or null while it waits.
//        Read-only (no CSRF): never a token, a caption or another automation's name.
// 401 signed out; 403 below viewer; 404 not_found or a bad id; 429 over the per-user rate limit; 503 while INSTAGRAM_ENABLED or IG_COMMENT_SELLING_ENABLED is off.
// Every response is private and uncached.

import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { igCommentSellingEnabled, instagramConfig } from '@/lib/instagram/config';
import { notEnabledResponse } from '@/lib/instagram/http';
import { nextPostStatus } from '@/lib/instagram/next-posts';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { actorOf, NO_STORE, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };
/** The link of an older post is read from Meta. As the other lists a page reads on its own; each "next post" trigger asks once. */
const READ_LIMIT = { limit: 30, windowMs: 60_000 };

export async function GET(request: Request, context: Context) {
  if (!instagramConfig() || !igCommentSellingEnabled()) return notEnabledResponse();
  try {
    const session = await requireSession(request);
    const limited = await checkRateLimit(`instagram:nextPost:${session.userId}`, READ_LIMIT);
    if (!limited.success) return rateLimitResponse(limited);
    const { id } = await context.params;
    return NextResponse.json({ triggers: await nextPostStatus(actorOf(session), id) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
