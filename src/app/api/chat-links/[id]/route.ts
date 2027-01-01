// /api/chat-links/<id> (v1.3-j, admins only): GET where the clicks came from, PATCH changes or archives the link.
// A link is never deleted, so its code is never given to another one.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { jsonBody, linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { trackedUrl } from '@/lib/chat-links/ref';
import { isUuid, linkDetails, updateLink } from '@/lib/chat-links/store';
import { linkOriginTx } from '@/lib/commerce/link-domain';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return linkNotFound();
    const details = await withTenant(tenantOf(ctx), (tx) => linkDetails(tx, ctx.accountId, id));
    return details ? NextResponse.json(details, { headers: noStore }) : linkNotFound();
  } catch (err) {
    return linkError(err);
  }
}

export async function PATCH(request: Request, { params }: Context) {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return linkNotFound();
    const limit = await checkRateLimit(`admin:chatLink:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await jsonBody(request);
    const { link, own } = await withTenant(tenantOf(ctx), async (tx) => ({
      link: await updateLink(tx, { ...tenantOf(ctx), userId: ctx.userId }, id, body), own: await linkOriginTx(tx, ctx.accountId),
    }));
    return link ? NextResponse.json({ link: { ...link, url: trackedUrl(link.code, own) } }, { headers: noStore }) : linkNotFound();
  } catch (err) {
    return linkError(err);
  }
}
