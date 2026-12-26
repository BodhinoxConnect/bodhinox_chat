// The rent of one phone number for one month, one price for all workspaces, in whole paise without GST (permission 'billing'; MFA-recent).
// GET - 200 { walletOn, prices }: whether this server charges rent, and all prices, newest start first.
// POST (CSRF-checked, rate-limited, audited) - { paise, validFrom: ISO time | null (now), reason (10..500) }. Adds a price; none is ever
//   changed or deleted. 201 { id }; 400 invalid / reason_required / invalid_voice_price / voice_price_in_past.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadVoiceNumberPrices, setVoiceNumberPrice } from '@/lib/platform/voice-lines';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'billing' });
    return NextResponse.json(await loadVoiceNumberPrices(), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'billing', mutation: true });
    return NextResponse.json(await setVoiceNumberPrice(admin, await request.json().catch(() => null)), { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
