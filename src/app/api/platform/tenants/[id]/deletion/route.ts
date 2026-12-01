// GET /api/platform/tenants/:id/deletion ('delete_workspace': super admins only) - 200 { preview }:
//   what deleting the workspace removes (members, members with no other workspace, contacts,
//   conversations, messages, connected WhatsApp numbers and Instagram accounts; counts only) and
//   whether it is refused (demo, live subscription, the admin's own current workspace) or already
//   ordered; 404 unknown.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { workspaceDeletionPreview } from '@/lib/platform/deletion';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'delete_workspace' });
    const { id } = await params;
    const preview = isUuid(id) ? await workspaceDeletionPreview(admin, id.toLowerCase()) : null;
    if (!preview) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json({ preview }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
