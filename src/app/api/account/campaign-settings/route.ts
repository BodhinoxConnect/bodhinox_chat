// GET /api/account/campaign-settings (any member): 200 { settings: { pause_on_category_change } }. Read as the member, under RLS.
// PUT (admins and owners) { pause_on_category_change: boolean }: saves it and answers the same. One audit row.
//   400 { error, code: invalid_setting }. CSRF/mutation origin is enforced by src/proxy.ts.
//   Behind CAMPAIGN_CATEGORY_PAUSE_ENABLED (404 when off, before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { AuthError } from '@/lib/auth/errors';
import { loadCampaignSettings, parseCampaignSettingsInput, saveCampaignSettings } from '@/lib/broadcasts/campaign-settings';
import { campaignCategoryPauseEnabled } from '@/lib/broadcasts/category-pause-flag';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

export async function GET() {
  if (!campaignCategoryPauseEnabled()) return off();
  try {
    return NextResponse.json({ settings: await loadCampaignSettings(tenantOf(await requireRole('viewer'))) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!campaignCategoryPauseEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`campaignSettings:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const settings = parseCampaignSettingsInput(await request.json().catch(() => null));
    return NextResponse.json({ settings: await saveCampaignSettings(tenantOf(ctx), settings) }, { headers });
  } catch (error) {
    if (error instanceof AuthError && error.code === 'invalid_setting')
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
