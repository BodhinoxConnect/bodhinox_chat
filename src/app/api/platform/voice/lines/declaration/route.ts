// The declaration of a line for outgoing calls (permission 'voice_declaration': super admins only, checked again in the database; MFA-recent).
// POST (CSRF-checked, rate-limited, audited in both trails) - 'declare' { lineId, declaredOn: YYYY-MM-DD, reference (1..120), reason (10..500) } or
//   'withdraw' { lineId, reason }: 200 { id }. 400 invalid / reason_required / invalid_voice_declaration; 403 platform_forbidden;
//   404 unknown_voice_line; 409 voice_declaration_exists / unknown_voice_declaration (none to withdraw) / try_again.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { changeVoiceDeclaration } from '@/lib/platform/voice-lines';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'voice_declaration', mutation: true });
    return NextResponse.json(await changeVoiceDeclaration(admin, await request.json().catch(() => null)), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
