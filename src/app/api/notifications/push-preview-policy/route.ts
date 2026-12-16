// PUT /api/notifications/push-preview-policy — { forbidden: boolean }: forbid (or allow again) names and
//   messages in push alerts for the whole workspace, over every member's own choice.
//   Admins and owners. 200 { forbidden }; 400 not a boolean; 403 other roles; 429 rate limited;
//   404 while PUSH_PREVIEW_ENABLED is off. CSRF/mutation origin is enforced by src/proxy.ts.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { pushPreviewEnabled, savePushPreviewPolicy } from '@/lib/notifications/push-preview';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function PUT(request: Request) {
  if (!pushPreviewEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`push:preview-policy:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const forbidden = ((await request.json().catch(() => null)) as { forbidden?: unknown } | null)?.forbidden;
    if (typeof forbidden !== 'boolean') return NextResponse.json({ error: 'forbidden must be true or false.' }, { status: 400 });
    await savePushPreviewPolicy(tenantOf(ctx), forbidden);
    return NextResponse.json({ forbidden }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
