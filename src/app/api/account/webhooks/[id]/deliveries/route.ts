// ============================================================
// GET /api/account/webhooks/[id]/deliveries — the endpoint's delivery log (admin+)
//
// Newest first, at most WEBHOOK_DELIVERY_LOG_LIMIT attempts from the past
// 30 days: event, delivery id, attempt, outcome, HTTP status and a short
// error code, never the payload. While API_LOGS_ENABLED is on, `stored` adds the failed
// deliveries that left that log but can still be resent (id, event, time, state). A foreign or unknown id is a 404;
// withTenant plus the admin-only webhook_deliveries RLS policy enforce tenancy.
// ============================================================

import { NextResponse } from 'next/server';

import { apiLogsEnabled } from '@/lib/api/logs-config';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { storedFailedDeliveries } from '@/lib/webhooks/failed-payloads';
import { listWebhookDeliveries } from '@/lib/webhooks/manage';

const noStore = { 'Cache-Control': 'private, no-store' };

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:webhookDeliveries:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    const deliveries = await listWebhookDeliveries(tenantOf(ctx), id);
    if (!deliveries)
      return NextResponse.json({ error: 'Webhook not found' }, { status: 404, headers: noStore });
    if (!apiLogsEnabled()) return NextResponse.json({ deliveries }, { headers: noStore });
    const logged = deliveries.flatMap((row) => row.delivery_id ?? []);
    return NextResponse.json({ deliveries, stored: await storedFailedDeliveries(tenantOf(ctx), id, logged) }, { headers: noStore });
  } catch (err) {
    return toErrorResponse(err);
  }
}
