// POST /api/platform/demo/reset (super_admin; MFA-recent, CSRF-checked, rate-limited) - body {}: queues
//   the reset of the demo workspace's sample data (removed by their fixed ids, then added again) before
//   answering; audited 'demo.reset'. The job never touches another workspace. 202 { queued: true };
//   404 no_demo.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformDemoReset } from '@/lib/platform/db';

const noStore = { 'Cache-Control': 'no-store' };
const Empty = z.strictObject({});

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'demo', mutation: true });
    if (!Empty.safeParse(await request.json().catch(() => null)).success)
      return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    await platformDemoReset(admin.email);
    return NextResponse.json({ queued: true }, { status: 202, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
