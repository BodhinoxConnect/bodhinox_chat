// /api/chat-links: tracked chat links (v1.3-j, admins only, 404 while CHAT_SOURCE_TRACKING_ENABLED is off).
//   GET   the links with their public address and counts
//   POST  a new link
// Mutations pass the proxy's session origin/CSRF check like every dashboard route.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { jsonBody, linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { trackedUrl } from '@/lib/chat-links/ref';
import { createLink, listLinks } from '@/lib/chat-links/store';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function GET() {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const links = await withTenant(tenantOf(ctx), (tx) => listLinks(tx, ctx.accountId));
    return NextResponse.json({ links: links.map((link) => ({ ...link, url: trackedUrl(link.code) })) }, { headers: noStore });
  } catch (err) {
    return linkError(err);
  }
}

export async function POST(request: Request) {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:chatLink:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await jsonBody(request);
    const link = await withTenant(tenantOf(ctx), (tx) => createLink(tx, { ...tenantOf(ctx), userId: ctx.userId }, body));
    return NextResponse.json({ link: { ...link, url: trackedUrl(link.code) } }, { status: 201, headers: noStore });
  } catch (err) {
    return linkError(err);
  }
}
