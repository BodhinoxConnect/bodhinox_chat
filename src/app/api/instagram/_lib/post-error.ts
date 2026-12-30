// v3.3-d: refusals of the posts routes: { error: <code>, post? } with the post as it is now. The screen has the texts.
import { NextResponse } from 'next/server';
import { PostError } from '@/lib/instagram/posts';
import { NO_STORE, routeError } from './route';

export function postRouteError(error: unknown): NextResponse {
  if (error instanceof PostError)
    return NextResponse.json({ error: error.code, ...(error.post ? { post: error.post } : {}) }, { status: error.status, headers: NO_STORE });
  return routeError(error);
}
