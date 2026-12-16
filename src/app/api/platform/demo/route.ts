// GET /api/platform/demo (super_admin only) - 200 { demo }: the demo workspace (name, link name, owner
//   email, when it was created, last seed/reset request, seed job status, when the last seed finished
//   and the rows it counted), or null.
// POST /api/platform/demo (super_admin; MFA-recent, CSRF-checked, rate-limited) - body { reason (10..500) }: creates the
//   one demo workspace "Bodhinox Connect Demo", owned by the signed-in admin's own user, and queues its
//   sample data before answering; audited 'demo.created'. A salesperson's login is never created
//   here: the owner invites them from the workspace's Team members screen. The reason is recorded in
//   the audit row. 201 { id }; 400 invalid / reason_required; 409 demo_exists (there is one already) or
//   demo_owner_invalid.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformDemo, platformDemoCreate } from '@/lib/platform/db';
import { demoReason } from '@/lib/platform/demo';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'demo' });
    return NextResponse.json({ demo: await platformDemo() }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'demo', mutation: true });
    const reason = demoReason(await request.json().catch(() => null));
    if (typeof reason !== 'string') return reason;
    return NextResponse.json({ id: await platformDemoCreate(admin.email, admin.userId, reason) }, { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
