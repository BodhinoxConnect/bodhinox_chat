// GET /api/platform/tenants/:id/members (platform admins, permission 'read') - 200 { members:
//   PlatformTenantMember[] }: name, email, role, joined, newest sign-in in this workspace and whether an
//   agent or viewer is limited to some channels; owners first. 404 unknown.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { getTenantMembers } from '@/lib/platform/console-data';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const members = await getTenantMembers((await params).id);
    if (!members) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json({ members }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
