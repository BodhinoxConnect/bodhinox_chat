// GET /api/platform/near-limits (every console role: permission 'read'; 404 for everyone else and
//   without PLATFORM_DATABASE_URL) - 200 { workspaces: [{ accountId, workspaceName, limitKey, used, cap }] }:
//   workspaces at 80% or more of a finite plan limit (the usage-alert sweep's armed alerts), fullest
//   first, at most 50. Workspace, limit, used and cap only, for upgrade outreach.

import { NextResponse } from 'next/server';
import { nearLimits } from '@/lib/platform/announcements';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'read' });
    return NextResponse.json({ workspaces: await nearLimits(50) }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
