// GET /api/platform/tenants/:id/channels (platform admins, permission 'read') - 200 { channels:
//   PlatformTenantChannels }: WhatsApp numbers and Instagram accounts (status and health metadata, never
//   tokens or keys) and the workspace's channel switches; 404 unknown.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { getTenantChannels } from '@/lib/platform/console-data';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const channels = await getTenantChannels((await params).id);
    if (!channels) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json({ channels }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
