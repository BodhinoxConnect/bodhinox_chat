// POST /api/chat-links/bulk (v1.3-k, admins only): one link for each teammate or each team that has none yet.
// Body { target: 'members' | 'teams', whatsappConfigId, prefill?, assignMode? }; answers { created, skipped }.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { jsonBody, linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { bulkCreateLinks } from '@/lib/chat-links/store';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:chatLink:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await jsonBody(request);
    const result = await withTenant(tenantOf(ctx), (tx) => bulkCreateLinks(tx, { ...tenantOf(ctx), userId: ctx.userId }, body));
    return NextResponse.json(result, { status: 201, headers: noStore });
  } catch (err) {
    return linkError(err);
  }
}
