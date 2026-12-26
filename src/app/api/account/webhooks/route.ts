// ============================================================
// /api/account/webhooks — dashboard management of outbound webhooks.
//
//   GET  — list endpoints (any member; the signing secret never leaves
//          the server after creation).
//   POST — register an endpoint (admin+). The plaintext secret is
//          returned exactly once, same contract as API keys.
//
// Same validation and storage as /api/v1/webhooks (lib/webhooks/manage).
// ============================================================

import { NextResponse } from 'next/server';

import { apiLogsEnabled } from '@/lib/api/logs-config';
import { tenantOf } from '@/lib/audience/http';
import { hasMinRole } from '@/lib/auth/roles';
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { voiceWebhookEventOn, webhookCrmEventsEnabled, webhookSourceEnabled } from '@/lib/webhooks/events';
import { createWebhook, listWebhooks, webhookDeliveryStats, WebhookInputError } from '@/lib/webhooks/manage';
import { requirePlanFeature } from '@/lib/billing/feature-gate';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const logs = apiLogsEnabled();
    return NextResponse.json({
      webhooks: await listWebhooks(ctx.db, ctx.accountId),
      // Settings offers the CRM events (v1.2-c) only while the server accepts them.
      crm_events_enabled: webhookCrmEventsEnabled(),
      // v3.2-d: the same for the Instagram comment event.
      source_events_enabled: webhookSourceEnabled(),
      // ca2-e: captured fields have their own switch; no key while it is off.
      ...(voiceWebhookEventOn('voice_field.proposed') ? { voice_field_events_enabled: true } : {}),
      // v1.3-o: the success rate, for the admins who can read the delivery log.
      api_logs_enabled: logs,
      ...(logs && hasMinRole(ctx.role, 'admin') ? { delivery_stats: await webhookDeliveryStats(tenantOf(ctx)) } : {}),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:webhookCreate:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await requirePlanFeature({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, 'api_access');
    const created = await createWebhook(ctx.db, ctx.accountId, ctx.userId, await request.json().catch(() => null));
    return NextResponse.json({ webhook: created }, { status: 201 });
  } catch (err) {
    if (err instanceof WebhookInputError) return NextResponse.json({ error: err.message }, { status: 400 });
    return toErrorResponse(err);
  }
}
