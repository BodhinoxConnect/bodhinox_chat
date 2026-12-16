// POST /api/platform/tickets/outbox/{id}/retry (platform roles with 'support', recent MFA, Origin and CSRF
//   checked) - puts one failed support-link event back in the queue with a fresh attempt budget; audited
//   in the platform and workspace audit trails. 200 { retried: true }; 404 not_found; 409 not_failed.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { retrySupportLinkEvent } from '@/lib/platform/support-tickets';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'support', mutation: true });
    const { id } = await context.params;
    await retrySupportLinkEvent(admin.email, id);
    return NextResponse.json({ retried: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
