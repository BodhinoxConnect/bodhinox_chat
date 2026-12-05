// POST /api/platform/demo/reset (super_admin; MFA-recent, CSRF-checked, rate-limited) - body { reason (10..500) }: queues
//   the reset of the demo workspace's sample data (removed by their fixed ids, then added again) before
//   answering; audited 'demo.reset' with the reason. The job never touches another workspace.
//   202 { queued: true }; 400 invalid / reason_required; 404 no_demo.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformDemoReset } from '@/lib/platform/db';
import { demoReason } from '@/lib/platform/demo';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'demo', mutation: true });
    const reason = demoReason(await request.json().catch(() => null));
    if (typeof reason !== 'string') return reason;
    await platformDemoReset(admin.email, reason);
    return NextResponse.json({ queued: true }, { status: 202, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
