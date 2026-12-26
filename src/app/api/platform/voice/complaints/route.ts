// Complaints about AI calls, of every workspace (read: permission 'health'; change: 'voice_lines'; MFA-recent).
// GET ?open=1&page=0 - 200 { linesOn, page, pageSize, total, items }: the open ones first, oldest first, then the newest closed ones. Codes and
//   dates, the workspace's name and whether a call is named: no number and no words.
// POST (CSRF-checked, rate-limited, audited in both trails) - { action, accountId, reason (10..500, without the number), ... }:
//   'record' { kind, source, phone }: 200 { id }. phone: with '+' or '00' and the country code, or null; it goes on the workspace's do-not-call
//     list, where only we can take it out.
//   'allow_number' { phone }: the person asked in writing to be called again. 200 { changed: false } when the number was not on the list.
//   No answer holds the number. 400 invalid / reason_required / reason_has_number / invalid_phone; 404 unknown_account; 409 try_again.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { changeVoiceComplaints, loadVoiceComplaints } from '@/lib/platform/voice-complaints';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'health' });
    return NextResponse.json(await loadVoiceComplaints(new URL(request.url).searchParams), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'voice_lines', mutation: true });
    return NextResponse.json(await changeVoiceComplaints(admin, await request.json().catch(() => null)), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
