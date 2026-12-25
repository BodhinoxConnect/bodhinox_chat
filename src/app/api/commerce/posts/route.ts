// GET /api/commerce/posts — the shop's articles (agents and above). 200 { posts, handle }.
// POST /api/commerce/posts { title, slug?, excerpt?, body?, image?, imageAlt?, author?, tags?, productIds?, seoTitle?, seoDescription?,
//   publish: 'draft'|'now'|'at', publishAt? } — add one (admins). 200 { post }; 400 { error, code, field }.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { createPost, listPosts, parsePostInput } from '@/lib/commerce/shop-posts';
import { readPostBody } from '@/lib/commerce/shop-post-body';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    return NextResponse.json(await listPosts(tenantOf(ctx)), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:posts:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parsePostInput(await readPostBody(request));
    return NextResponse.json({ post: await createPost({ ...tenantOf(ctx), userId: ctx.userId }, input) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
