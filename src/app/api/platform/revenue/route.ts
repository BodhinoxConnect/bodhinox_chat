// GET /api/platform/revenue (platform admins with 'billing') - 200 { revenue: PlatformRevenue }: Bodhinox's own
//   subscription revenue (monthly recurring revenue per currency from active paid subscriptions and the active price
//   rows, normalised to a month) and the last 30 days' new paid subscriptions, upgrades, downgrades and cancellations
//   (workspace counts). Never a workspace's own customer revenue. The demo workspace is not counted.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformRevenue } from '@/lib/platform/db';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'billing' });
    return NextResponse.json({ revenue: await platformRevenue() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
