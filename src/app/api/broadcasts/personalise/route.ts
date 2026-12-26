// GET /api/broadcasts/personalise — which parts of safer personalised campaigns (v3.1-a) and one-time codes (backlog 341) the wizard may show. 404 while every
// switch is off, which is how the wizard knows to show nothing new. Reads no workspace data.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { campaignFallbackValuesEnabled, campaignMediaPerPersonEnabled } from '@/lib/broadcasts/personalise-flag';
import { oneTimeCodesEnabled } from '@/lib/commerce/one-time-code-config';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const fallbackValues = campaignFallbackValuesEnabled();
  const mediaPerPerson = campaignMediaPerPersonEnabled();
  const oneTimeCodes = oneTimeCodesEnabled();
  if (!fallbackValues && !mediaPerPerson && !oneTimeCodes) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaigns require an agent role');
    return NextResponse.json({ fallback_values: fallbackValues, media_per_person: mediaPerPerson,
      // Only admins create coupons, so only they are offered one-time codes.
      ...(oneTimeCodes && hasMinRole(session.role, 'admin') ? { one_time_codes: true } : {}) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
