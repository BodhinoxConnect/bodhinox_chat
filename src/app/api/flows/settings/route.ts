// The workspace's switch for keyword replies and its own order of flows (A06, 123 and 135; src/lib/flows/settings.ts).
// 404 not_available while FLOW_MANAGE_TOOLS_ENABLED is off.
// GET (any member): 200 { keyword_replies_off, keyword_replies_changed_at, keyword_replies_changed_by, flow_order, favourite_flows }.
//   flow_order holds flow ids of all channels, first first; favourite_flows the caller's own stars. Flows that are gone are left out.
//   ?flows=1 adds live_flows, oldest first: { id, name, channel, kinds } of each live flow that can have an order, as published,
//   and draft_differs: whether the triggers of its draft are others.
// PUT (admins and owners), exactly one of:
//   { keyword_replies_off: boolean }
//   { flow_order, previous_order }: the whole new list (at most 500) and the list the screen read.
//   200 the settings without favourite_flows; 400 invalid_settings | order_too_long; 404 flow_not_found (also another workspace's);
//   409 order_changed with flow_order as it is now; 413 too_large. A change is audited.
// CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { readJsonBody } from '@/lib/data/body';
import { flowManageToolsEnabled } from '@/lib/flows/extra-steps-flag';
import { loadFlowSettings, saveFlowSettings } from '@/lib/flows/settings';
import { flowSettingsError, flowToolsOff, noStore } from '@/lib/flows/settings-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

/** Two lists of 500 ids are about 39 KB. */
const MAX_BYTES = 48 * 1024;

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    if (!flowManageToolsEnabled()) return flowToolsOff();
    return NextResponse.json(await loadFlowSettings(tenantOf(ctx), new URL(request.url).searchParams.get('flows') === '1'), { headers: noStore });
  } catch (error) {
    return flowSettingsError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!flowManageToolsEnabled()) return flowToolsOff();
    const limit = await checkRateLimit(`flows:settings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json(await saveFlowSettings(tenantOf(ctx), await readJsonBody(request, MAX_BYTES)), { headers: noStore });
  } catch (error) {
    return flowSettingsError(error);
  }
}
