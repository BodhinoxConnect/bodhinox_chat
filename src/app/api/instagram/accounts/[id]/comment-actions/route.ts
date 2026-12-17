// POST /api/instagram/accounts/{id}/comment-actions — admin (igp-d). Queues one moderation action and answers
// 202 { id, status: 'queued' }; the worker runs it once. Body (strict):
//   { action: 'reply', media_id, comment_id, text }          { action: 'hide' | 'unhide', media_id, comment_id }
//   { action: 'delete', media_id, comment_id, confirm: true } { action: 'comments_off' | 'comments_on', media_id }
// 400 invalid_request; 403 below admin or without Origin/CSRF proof; 404 not_found; 409 action_in_progress, token,
// permission or disconnected; 429 rate limited; 503 while INSTAGRAM_COMMENT_MODERATION_ENABLED is off.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requestCommentAction, type CommentActionInput } from '@/lib/instagram/comment-moderation';
import { instagramCommentModerationEnabled, instagramConfig } from '@/lib/instagram/config';
import { validCommentReply } from '@/lib/instagram/graph-limits';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { moderationRouteError } from '../../../_lib/moderation-error';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson } from '../../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

const Id = z.string().regex(/^\d{1,32}$/);
const Body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('reply'), media_id: Id, comment_id: Id, text: z.string().refine(validCommentReply) }).strict(),
  z.object({ action: z.enum(['hide', 'unhide']), media_id: Id, comment_id: Id }).strict(),
  z.object({ action: z.literal('delete'), media_id: Id, comment_id: Id, confirm: z.literal(true) }).strict(),
  z.object({ action: z.enum(['comments_off', 'comments_on']), media_id: Id }).strict(),
]);

function toInput(body: z.infer<typeof Body>): CommentActionInput {
  const mediaId = body.media_id;
  switch (body.action) {
    case 'reply': return { action: body.action, mediaId, commentId: body.comment_id, text: body.text };
    case 'comments_off':
    case 'comments_on': return { action: body.action, mediaId };
    default: return { action: body.action, mediaId, commentId: body.comment_id };
  }
}

export async function POST(request: Request, context: Context) {
  if (!instagramConfig() || !instagramCommentModerationEnabled()) return notEnabledResponse();
  try {
    const session = await adminMutation(request, 'commentAction', { limit: 30, windowMs: 60_000 });
    if (session instanceof NextResponse) return session;
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    return NextResponse.json(await requestCommentAction(actorOf(session), id, toInput(parsed.data)), { status: 202, headers: NO_STORE });
  } catch (error) {
    return moderationRouteError(error);
  }
}
