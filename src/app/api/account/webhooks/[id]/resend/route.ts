// ============================================================
// POST /api/account/webhooks/[id]/resend — send a failed delivery again (admin+, v1.3-o)
//
// Body { delivery_id }. Queues one job with the stored payload: the same bytes and event id, a fresh
// signature. The job is committed before the answer and a double click queues one. 404 while
// API_LOGS_ENABLED is off, and for a foreign endpoint or a delivery that is no longer stored. The
// payload is never returned.
// ============================================================

import { NextResponse } from 'next/server';

import { apiLogsEnabled } from '@/lib/api/logs-config';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { withTenant } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { claimResendAndQueue } from '@/lib/webhooks/failed-payloads';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const answer = (status: number, body: Record<string, unknown>) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiLogsEnabled()) return answer(404, { error: 'not_found' });
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:webhookResend:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as { delivery_id?: unknown } | null;
    const deliveryId = body?.delivery_id;
    if (!UUID.test(id) || typeof deliveryId !== 'string' || !deliveryId || deliveryId.length > 64)
      return answer(400, { error: "'delivery_id' is required" });
    const tenant = tenantOf(ctx);
    const [endpoint] = await withTenant(tenant, (tx) => tx.$queryRaw<{ url: string; is_active: boolean }[]>`
      SELECT url, is_active FROM webhook_endpoints WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid`);
    if (!endpoint) return answer(404, { error: 'Webhook not found' });
    // A plan without API access sends no webhooks, resent ones included.
    await requirePlanFeature(tenant, 'api_access');
    if (!endpoint.is_active) return answer(409, { error: 'This webhook is switched off', code: 'endpoint_off' });
    // Checked again, with the pinned address, when the job sends it.
    if (!(await isDeliverableUrl(endpoint.url)))
      return answer(422, { error: 'This URL cannot receive webhooks', code: 'blocked_target' });

    const outcome = await claimResendAndQueue(ctx.accountId, id, deliveryId);
    if (outcome === 'not_found') return answer(404, { error: 'This delivery is no longer stored' });
    if (outcome === 'already_queued') return answer(409, { error: 'Already queued', code: 'already_queued' });
    try {
      await withTenant(tenant, (tx) => tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'webhook.delivery_resent',${id},${JSON.stringify({ delivery_id: deliveryId })}::jsonb)`);
    } catch {
      // The job is already committed, so the answer stays 202.
      console.error('[webhooks] resend audit failed for', id);
    }
    return answer(202, { queued: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
