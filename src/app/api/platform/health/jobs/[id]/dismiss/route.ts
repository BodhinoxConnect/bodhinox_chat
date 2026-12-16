// POST /api/platform/health/jobs/{id}/dismiss (platform admins with 'health', recent MFA, origin checked) -
//   body { reason (3-500 chars) }. Records that this failure was looked at (who, when, why) and hides it from the
//   Health page's default list; the job itself is never changed or deleted, so it can still be requeued. Audited in
//   the platform and workspace audit trails. A job whose provider send outcome is uncertain is refused: it must be
//   reconciled. 200 { dismissed: true } (also when it was already dismissed); 400 reason_required; 404 not_found;
//   409 not_failed / needs_reconciliation.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { dismissFailedJob } from '@/lib/platform/health';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'health', mutation: true });
    const { id } = await context.params;
    await dismissFailedJob(admin, id, await request.json().catch(() => null));
    return NextResponse.json({ dismissed: true }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
