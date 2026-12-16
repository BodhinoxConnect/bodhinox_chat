// /api/account/incoming-hooks/<id> (v1.2-d, admins only): PATCH changes a link's settings, DELETE removes the link
// and its receipts. Turning a link on re-checks the plan.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { withTenant } from '@/lib/db/tenant';
import { incomingHooksEnabled } from '@/lib/integrations/incoming-hooks/config';
import { hookError, hookNotFound, jsonBody, noStore } from '@/lib/integrations/incoming-hooks/http';
import { deleteHook, isUuid, updateHook } from '@/lib/integrations/incoming-hooks/store';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const EDITABLE = ['name', 'enabled', 'action', 'mapping', 'template_name', 'template_language', 'whatsapp_config_id', 'flow_id',
  'default_country_code', 'hourly_cap'];

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return hookNotFound();
    const limit = await checkRateLimit(`admin:incomingHook:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const patch = Object.fromEntries(Object.entries(await jsonBody(request)).filter(([key]) => EDITABLE.includes(key)));
    if (patch.enabled === true) await requirePlanFeature(tenantOf(ctx), 'api_access');
    const hook = await withTenant(tenantOf(ctx), (tx) => updateHook(tx, { ...tenantOf(ctx), userId: ctx.userId }, id, patch));
    return hook ? NextResponse.json({ hook }, { headers: noStore }) : hookNotFound();
  } catch (err) {
    return hookError(err);
  }
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return hookNotFound();
    const limit = await checkRateLimit(`admin:incomingHook:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const deleted = await withTenant(tenantOf(ctx), (tx) => deleteHook(tx, { ...tenantOf(ctx), userId: ctx.userId }, id));
    return deleted ? NextResponse.json({ deleted: true }, { headers: noStore }) : hookNotFound();
  } catch (err) {
    return hookError(err);
  }
}
