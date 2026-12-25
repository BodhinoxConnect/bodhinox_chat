// GET /api/platform/voice (platform admins with the 'health' permission) - 200 { check, hasCalls, summary, problems,
//   truncated }: AI phone calls across workspaces. How well Plivo's call records are read, lines by status, counts of the
//   last 24 hours and 7 days, reply time, and the newest 100 calls that need a look. Ids, codes and counts only: no phone
//   number, contact, spoken word or token. Read-only.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadVoiceHealth } from '@/lib/platform/voice-health';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'health' });
    return NextResponse.json(await loadVoiceHealth(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
