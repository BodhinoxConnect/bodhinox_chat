// GET /api/broadcasts/personalise — which parts of safer personalised campaigns (v3.1-a) the wizard may show. 404 while both
// switches are off, which is how the wizard knows to show nothing new. Reads no workspace data.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { campaignFallbackValuesEnabled, campaignMediaPerPersonEnabled } from '@/lib/broadcasts/personalise-flag';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const fallbackValues = campaignFallbackValuesEnabled();
  const mediaPerPerson = campaignMediaPerPersonEnabled();
  if (!fallbackValues && !mediaPerPerson) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaigns require an agent role');
    return NextResponse.json({ fallback_values: fallbackValues, media_per_person: mediaPerPerson }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
