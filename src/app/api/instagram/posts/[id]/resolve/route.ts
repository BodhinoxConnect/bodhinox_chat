// v3.3-d: an admin's answer to a post that needs a look (resolvePost in scheduled-posts.ts).
// POST { outcome: 'published' | 'drop' } | { outcome: 'try_again', scheduled_at? }   admin, Origin + CSRF, rate limited -> { post }
// 409 already_published (Instagram has it; the post is now published and nothing is sent) | not_open, both with `post`;
// 502 check_failed: Instagram could not be asked, nothing changed; 404; 503 while Instagram is off, for try_again also while posting is.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { checkPostTime } from '@/lib/instagram/posts';
import { resolvePost } from '@/lib/instagram/scheduled-posts';
import { postRouteError } from '../../../_lib/post-error';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson } from '../../../_lib/route';

export const runtime = 'nodejs';

const Body = z.union([
  z.object({ outcome: z.enum(['published', 'drop']) }).strict(),
  z.object({ outcome: z.literal('try_again'), scheduled_at: z.iso.datetime({ offset: true }).optional() }).strict(),
]);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!instagramConfig()) return notEnabledResponse();
    const session = await adminMutation(request, 'posts');
    if (session instanceof NextResponse) return session;
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    const at = 'scheduled_at' in parsed.data && parsed.data.scheduled_at ? checkPostTime(new Date(parsed.data.scheduled_at)) : undefined;
    return NextResponse.json({ post: await resolvePost(actorOf(session), id, parsed.data.outcome, at) }, { headers: NO_STORE });
  } catch (error) {
    return postRouteError(error);
  }
}
