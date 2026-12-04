// GET /api/platform/tenants/:id/activity?days=30 (platform admins, permission 'read'; days 7..90) -
//   200 { activity: PlatformTenantActivity }: message, conversation, AI, paid-order and booking counts
//   from the daily rollups and a per-day messages in/out series. Counts only, never revenue. 400 on a
//   malformed days; 404 unknown.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { getTenantActivity, parseActivityDays } from '@/lib/platform/console-data';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const days = parseActivityDays(new URL(request.url).searchParams);
    if (days === null) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    const activity = await getTenantActivity((await params).id, days);
    if (!activity) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json({ activity }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
