// PUT /api/flows/favourites (any member) { flow_id, favourite: boolean } — star or unstar one flow for the caller alone (A06, 123).
//   200 { favourite_flows }: the caller's whole list, oldest star first; 400 invalid_settings; 404 flow_not_found (also another
//   workspace's; only when starring), or not_available while FLOW_MANAGE_TOOLS_ENABLED is off; 409 favourites_limit (100); 413 too_large.
// Saving the same value twice changes nothing. The list is read with GET /api/flows/settings. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { readJsonBody } from '@/lib/data/body';
import { flowManageToolsEnabled } from '@/lib/flows/extra-steps-flag';
import { setFavouriteFlow } from '@/lib/flows/settings';
import { flowSettingsError, flowToolsOff, noStore } from '@/lib/flows/settings-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    if (!flowManageToolsEnabled()) return flowToolsOff();
    const limit = await checkRateLimit(`flows:favourites:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json({ favourite_flows: await setFavouriteFlow(tenantOf(ctx), await readJsonBody(request, 1024)) }, { headers: noStore });
  } catch (error) {
    return flowSettingsError(error);
  }
}
