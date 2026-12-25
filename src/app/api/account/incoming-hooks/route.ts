// /api/account/incoming-hooks: incoming webhook links (v1.2-d, admins only, 404 while INCOMING_HOOKS_ENABLED is off).
//   GET   the links with their receipts of the last 24 hours by status (never the token)
//   POST  a new link; its address, which holds the token, is returned ONCE
// Mutations pass the proxy's session origin/CSRF check like every dashboard route.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { withTenant } from '@/lib/db/tenant';
import { incomingHooksEnabled } from '@/lib/integrations/incoming-hooks/config';
import { hookError, hookNotFound, jsonBody, noStore } from '@/lib/integrations/incoming-hooks/http';
import { createHook, listHooks, receiptCounts24h } from '@/lib/integrations/incoming-hooks/store';
import { hookUrl } from '@/lib/integrations/incoming-hooks/token';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function GET() {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const hooks = await withTenant(tenantOf(ctx), async (tx) => {
      const list = await listHooks(tx, ctx.accountId);
      const counts = await receiptCounts24h(tx, ctx.accountId);
      return list.map((hook) => ({ ...hook, counts_24h: counts.get(hook.id) ?? {} }));
    });
    return NextResponse.json({ hooks }, { headers: noStore });
  } catch (err) {
    return hookError(err);
  }
}

export async function POST(request: Request) {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:incomingHook:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await requirePlanFeature(tenantOf(ctx), 'api_access');
    const body = await jsonBody(request);
    const { hook, token } = await withTenant(tenantOf(ctx), (tx) => createHook(tx, { ...tenantOf(ctx), userId: ctx.userId }, body));
    return NextResponse.json({ hook: { ...hook, counts_24h: {} }, url: hookUrl(token) }, { status: 201, headers: noStore });
  } catch (err) {
    return hookError(err);
  }
}
