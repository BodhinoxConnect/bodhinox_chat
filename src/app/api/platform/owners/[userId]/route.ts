// GET /api/platform/owners/:userId (platform admins, permission 'read') - 200 { owner: PlatformOwnerDetail }:
//   the owner row plus whether an MFA factor is verified and the person's trial record (started, ends,
//   workspace); 404 when the user owns no workspace.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { getOwner } from '@/lib/platform/console-data';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ userId: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const owner = await getOwner((await params).userId);
    if (!owner) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json({ owner }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
