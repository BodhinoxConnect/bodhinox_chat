// The price of a minute of an AI phone call, one for all workspaces, in whole paise without GST (permission 'billing'; MFA-recent).
// GET - 200 { walletOn, prices }: whether this server charges calls, and all prices, newest start first.
// POST (CSRF-checked, rate-limited, audited) - { paise, validFrom: ISO time | null (now), reason (10..500) }. Adds a price; none is ever
//   changed or deleted. 201 { id }; 400 invalid / reason_required / invalid_voice_price / voice_price_in_past.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadVoicePrices, setVoicePrice } from '@/lib/platform/voice-wallet';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'billing' });
    return NextResponse.json(await loadVoicePrices(), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'billing', mutation: true });
    return NextResponse.json(await setVoicePrice(admin, await request.json().catch(() => null)), { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
