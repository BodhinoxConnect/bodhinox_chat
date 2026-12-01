// GET /api/platform/demo (super_admin only) - 200 { demo }: the demo workspace (name, link name, owner
//   email, when it was created, last seed/reset request, seed job status, when the last seed finished
//   and the rows it counted), or null.
// POST /api/platform/demo (super_admin; MFA-recent, CSRF-checked, rate-limited) - body {}: creates the
//   one demo workspace "Bodhinox Connect Demo", owned by the signed-in admin's own user, and queues its
//   sample data before answering; audited 'demo.created'. A salesperson's login is never created
//   here: the owner invites them from the workspace's Team members screen. 201 { id }; 409
//   demo_exists (there is one already) or demo_owner_invalid.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformDemo, platformDemoCreate } from '@/lib/platform/db';

const noStore = { 'Cache-Control': 'no-store' };
const Empty = z.strictObject({});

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
    if (!Empty.safeParse(await request.json().catch(() => null)).success)
      return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json({ id: await platformDemoCreate(admin.email, admin.userId) }, { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
