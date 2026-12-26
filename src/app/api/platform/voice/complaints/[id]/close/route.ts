// Closes a complaint about an AI call, also one that the workspace wrote down (permission 'voice_lines'; MFA-recent).
// POST (CSRF-checked, rate-limited, audited in both trails) - { accountId, result: solved | not_ours | not_true, reason (10..500) }:
//   200 { changed: false } when it was closed with this result already. 400 invalid / reason_required; 404 not_found / unknown_voice_complaint
//   (also when it is not of this workspace); 409 voice_complaint_closed (with another result) / try_again.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { isUuid } from '@/lib/platform/tenants';
import { closeVoiceComplaint } from '@/lib/platform/voice-complaints';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'voice_lines', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json(await closeVoiceComplaint(admin, id.toLowerCase(), await request.json().catch(() => null)), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
