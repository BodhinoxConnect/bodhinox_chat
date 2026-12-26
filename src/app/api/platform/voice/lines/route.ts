// Phone lines of other workspaces (permission 'voice_lines': super admins and support; MFA-recent).
// GET - 200 { linesOn, requests, lines }: requests with their step, legal name and reason, lines with their state, and for both the workspace's
//   ids and approval at the phone company. Of a phone number only the last 4 digits.
// POST (CSRF-checked, rate-limited, audited in both trails) - { action, reason (10..500), ... }: 200 { changed: false } when it was already so.
//   'request' { requestId, status: checking | needs_customer | rejected, reasonCode (null only for checking) }
//   'link' { accountId, subaccountId, complianceId }: complianceId null = no application yet; both null = undo the link.
//   400 invalid / reason_required / invalid_voice_line_request / invalid_provider_id; 404 unknown_voice_line_request / unknown_account;
//   409 voice_line_request_move / provider_id_in_use (never says whose it is) / try_again.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { changeVoiceLines, loadVoiceLines } from '@/lib/platform/voice-lines';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'voice_lines' });
    return NextResponse.json(await loadVoiceLines(), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'voice_lines', mutation: true });
    return NextResponse.json(await changeVoiceLines(admin, await request.json().catch(() => null)), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
