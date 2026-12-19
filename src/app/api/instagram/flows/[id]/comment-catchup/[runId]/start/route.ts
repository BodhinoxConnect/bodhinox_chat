// POST /api/instagram/flows/{id}/comment-catchup/{runId}/start — admin (v2.4-a). Queues the previewed run (body {})
// and answers 202 { id, status: 'queued' }; the job is queued in the same transaction. The run sends exactly the
// comments frozen at preview.
// 400 invalid_request (a body, or nothing to send); 401 signed out; 403 below admin or without Origin/CSRF proof;
// 404 not_found (bad ids, another workspace's run, not a preview); 409 catchup_expired (preview older than 15
// minutes) or catchup_in_progress (another run of this Instagram account is queued or running); 429 rate limited;
// 503 while INSTAGRAM_ENABLED or IG_COMMENT_CATCHUP_ENABLED is off. Every response is private and uncached.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { startCatchup } from '@/lib/instagram/comment-catchup';
import { igCommentCatchupEnabled, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson, routeError } from '../../../../../_lib/route';

export const runtime = 'nodejs';

/** The rate limit's 429, private and uncached like every other answer here. */
const limited = (response: NextResponse) => { response.headers.set('Cache-Control', NO_STORE['Cache-Control']); return response; };
type Context = { params: Promise<{ id: string; runId: string }> };

const Body = z.object({}).strict();

export async function POST(request: Request, context: Context) {
  if (!instagramConfig() || !igCommentCatchupEnabled()) return notEnabledResponse();
  try {
    const session = await adminMutation(request, 'commentCatchupStart', { limit: 10, windowMs: 10 * 60_000 });
    if (session instanceof NextResponse) return limited(session);
    const { id, runId } = await context.params;
    if (!isUuid(id) || !isUuid(runId)) return instagramErrorResponse('not_found');
    if (!Body.safeParse(await readJson(request)).success) return instagramErrorResponse('invalid_request');
    return NextResponse.json(await startCatchup(actorOf(session), id, runId), { status: 202, headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
