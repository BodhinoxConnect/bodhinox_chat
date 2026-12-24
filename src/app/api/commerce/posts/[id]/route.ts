// GET /api/commerce/posts/<id> — one article for the editor (agents and above). 200 { post }.
// PUT /api/commerce/posts/<id> { ...as POST, version } — save it (admins). 409 conflict when it was saved elsewhere since.
// DELETE /api/commerce/posts/<id> — remove it (admins). 200 { ok: true }; 404 not_found.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { deletePost, getPost, parsePostInput, savePost } from '@/lib/commerce/shop-posts';
import { readPostBody } from '@/lib/commerce/shop-post-body';
import { isUuid, StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

type Params = { params: Promise<{ id: string }> };

async function postId({ params }: Params): Promise<string> {
  const { id } = await params;
  if (!isUuid(id)) throw new StoreError('not_found');
  return id;
}

export async function GET(_request: Request, params: Params) {
  try {
    const ctx = await requireRole('agent');
    return NextResponse.json({ post: await getPost(tenantOf(ctx), await postId(params)) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function PUT(request: Request, params: Params) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:posts:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await postId(params);
    const body = await readPostBody(request) as { version?: unknown } | null;
    return NextResponse.json({ post: await savePost({ ...tenantOf(ctx), userId: ctx.userId }, id, parsePostInput(body), body?.version) });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function DELETE(_request: Request, params: Params) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:posts:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await deletePost({ ...tenantOf(ctx), userId: ctx.userId }, await postId(params));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
