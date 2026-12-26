// GET /api/platform/voice/usage?from=YYYY-MM-DD&to=YYYY-MM-DD (permission 'billing'; MFA-recent) - 200 { days }: AI phone calls of all
//   workspaces per day of India time, both days included, at most 93: what the phone company reported, speech and AI use, and our charge.
//   Counts, seconds and paise only. 400 invalid. Read-only.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadVoiceUsage } from '@/lib/platform/voice-wallet';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'billing' });
    return NextResponse.json(await loadVoiceUsage(new URL(request.url).searchParams), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
