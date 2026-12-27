// GET /api/platform/voice/pilot?days=7|14|28 (permission 'health'; MFA-recent) - 200 { linesOn, days, workspaces }: what a pilot of AI phone calls
//   is judged by, per workspace and language, with counts, target and state. 14 days without `days`. Counts only: no phone number, call id or
//   spoken word. 400 invalid. Read-only.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadVoicePilot } from '@/lib/platform/voice-pilot';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'health' });
    return NextResponse.json(await loadVoicePilot(new URL(request.url).searchParams), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
