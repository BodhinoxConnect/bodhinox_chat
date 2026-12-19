// /api/instagram/flows/{id}/comment-catchup — admin (v2.4-a, "Run on recent comments").
//   GET   the flow's 5 newest runs with their reply outcomes.
//   POST  preview: reads the posts' last 7 days of comments from Meta, stores the chosen comment ids on a 'preview'
//         run and answers 200 { runId, total, publicReply, sample, skipped, expiresAt }. Body (strict, all optional):
//         { instagram_account_id: uuid, media_ids: 1-10 digit ids, public_reply: boolean } (public_reply: also post
//         the trigger's public reply under the old comments; off = DM only).
// 400 invalid_request; 401 signed out; 403 below admin or (POST) without Origin/CSRF proof; 404 not_found or a bad
// id; 409 flow_not_eligible, token, permission or disconnected; 429 rate limited or Meta throttled; 502 meta_error;
// 503 while INSTAGRAM_ENABLED or IG_COMMENT_CATCHUP_ENABLED is off. Every response is private and uncached.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { listCatchupRuns, previewCatchup } from '@/lib/instagram/comment-catchup';
import { igCommentCatchupEnabled, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';

/** The rate limit's 429, private and uncached like every other answer here. */
const limited = (response: NextResponse) => { response.headers.set('Cache-Control', NO_STORE['Cache-Control']); return response; };
type Context = { params: Promise<{ id: string }> };

const Body = z.object({
  instagram_account_id: z.string().uuid().optional(),
  media_ids: z.array(z.string().regex(/^\d{1,32}$/)).min(1).max(10).optional(),
  public_reply: z.boolean().optional(),
}).strict();

const enabled = () => instagramConfig() !== null && igCommentCatchupEnabled();

export async function GET(request: Request, context: Context) {
  if (!enabled()) return notEnabledResponse();
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'admin')) return instagramErrorResponse('forbidden');
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    return NextResponse.json({ runs: await listCatchupRuns(actorOf(session), id) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}

export async function POST(request: Request, context: Context) {
  if (!enabled()) return notEnabledResponse();
  try {
    const session = await adminMutation(request, 'commentCatchupPreview', { limit: 10, windowMs: 10 * 60_000 });
    if (session instanceof NextResponse) return limited(session);
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    return NextResponse.json(await previewCatchup(actorOf(session), id, parsed.data), { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
