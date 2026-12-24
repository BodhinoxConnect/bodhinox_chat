// Error mapping of the comment moderation routes (igp-d): the 409 action_in_progress on top of the shared
// Instagram errors.
import { NextResponse } from 'next/server';
import { CommentModerationError } from '@/lib/instagram/comment-moderation';
import { NO_STORE } from '@/lib/instagram/http';
import { routeError } from './route';

export function moderationRouteError(error: unknown): NextResponse {
  if (error instanceof CommentModerationError) return NextResponse.json({ error: error.code }, { status: 409, headers: NO_STORE });
  return routeError(error);
}
