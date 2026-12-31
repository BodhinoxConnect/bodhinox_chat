// v3.3-d: Instagram posts made here (src/lib/instagram/posts.ts). 503 instagram_not_enabled while Instagram is off; a new post also
// while IG_PUBLISHING_ENABLED is off or IG_PUBLISHING_ACCOUNTS leaves the workspace out (the list then says publishingEnabled: false).
// GET  /api/instagram/posts?instagram_account_id=&status=draft,scheduled&page=0   any member: 25 per page
//      -> { posts, total, page, pageSize, publishingEnabled }
//      &from=<ISO>&to=<ISO>, both or neither, at most 62 days apart (the calendar, v3.3-e): the posts published in that time, or planned for
//      it when they are not published; 100 per page.
// POST { instagram_account_id, kind, caption?, share_to_feed?, files?: [{ id, alt_text? }], mode: 'now' | 'schedule' | 'draft', scheduled_at?,
//        auto_dm?: { flow_id, code }, first_comment? }
//      admin, Origin + CSRF, rate limited -> 201 { post }, answered only after the post is stored. Refusals: PostError in posts.ts.
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { igPublishingEnabled, igPublishingSwitchOn, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { createPost, listPosts, POST_STATUSES, PostCreate, postRange, type PostStatus } from '@/lib/instagram/posts';
import { postRouteError } from '../_lib/post-error';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson } from '../_lib/route';

export const runtime = 'nodejs';
/** A caption and ten alt texts, with room for escapes. */
const MAX_BODY = 65_536;

export async function GET(request: Request) {
  try {
    if (!instagramConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    const query = new URL(request.url).searchParams;
    const instagramAccountId = query.get('instagram_account_id') || null;
    const statuses = (query.get('status') ?? '').split(',').filter(Boolean);
    const page = query.get('page') ?? '0';
    const range = postRange(query.get('from'), query.get('to'));
    if (range === 'invalid' || (instagramAccountId && !isUuid(instagramAccountId)) || !/^\d{1,4}$/.test(page) || statuses.some((s) => !(POST_STATUSES as readonly string[]).includes(s)))
      return instagramErrorResponse('invalid_request');
    return NextResponse.json(await listPosts(actorOf(session), { instagramAccountId, statuses: statuses as PostStatus[], page: Number(page), range }), { headers: NO_STORE });
  } catch (error) {
    return postRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    if (!igPublishingSwitchOn()) return notEnabledResponse();
    const session = await adminMutation(request, 'posts');
    if (session instanceof NextResponse) return session;
    if (!igPublishingEnabled(session.accountId)) return notEnabledResponse();
    const parsed = PostCreate.safeParse(await readJson(request, MAX_BODY));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    return NextResponse.json({ post: await createPost(actorOf(session), parsed.data) }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return postRouteError(error);
  }
}
