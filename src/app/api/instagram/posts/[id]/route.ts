// v3.3-d: one Instagram post.
// GET   any member -> { post }
// PATCH admin, Origin + CSRF, rate limited -> { post }
//       { version, status: 'cancelled' }: works with IG_PUBLISHING_ENABLED off too, so a waiting post can always be stopped.
//       { version, ...any field of POST /api/instagram/posts }: the post gets version + 1.
//       409 version_changed | not_changeable (publishing or finished), both with `post` as it is now.
// 404 not_found (also another workspace's id); 503 while Instagram is off.
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { changePost, getPost, PostChange } from '@/lib/instagram/posts';
import { postRouteError } from '../../_lib/post-error';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson } from '../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    if (!instagramConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    return NextResponse.json({ post: await getPost(actorOf(session), id) }, { headers: NO_STORE });
  } catch (error) {
    return postRouteError(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    if (!instagramConfig()) return notEnabledResponse();
    const session = await adminMutation(request, 'posts');
    if (session instanceof NextResponse) return session;
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const parsed = PostChange.safeParse(await readJson(request, 65_536));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    return NextResponse.json({ post: await changePost(actorOf(session), id, parsed.data) }, { headers: NO_STORE });
  } catch (error) {
    return postRouteError(error);
  }
}
