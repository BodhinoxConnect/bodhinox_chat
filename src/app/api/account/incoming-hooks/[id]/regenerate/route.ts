// POST /api/account/incoming-hooks/<id>/regenerate (v1.2-d, admins only): a new address, returned ONCE. The old one
// stops working at once.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { withTenant } from '@/lib/db/tenant';
import { incomingHooksEnabled } from '@/lib/integrations/incoming-hooks/config';
import { hookError, hookNotFound, noStore } from '@/lib/integrations/incoming-hooks/http';
import { isUuid, regenerateHookToken } from '@/lib/integrations/incoming-hooks/store';
import { hookUrl } from '@/lib/integrations/incoming-hooks/token';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return hookNotFound();
    const limit = await checkRateLimit(`admin:incomingHook:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await requirePlanFeature(tenantOf(ctx), 'api_access');
    const token = await withTenant(tenantOf(ctx), (tx) => regenerateHookToken(tx, { ...tenantOf(ctx), userId: ctx.userId }, id));
    return token ? NextResponse.json({ url: hookUrl(token) }, { headers: noStore }) : hookNotFound();
  } catch (err) {
    return hookError(err);
  }
}
