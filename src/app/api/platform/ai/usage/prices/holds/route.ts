// POST /api/platform/ai/usage/prices/holds (permission 'ai_settings': super_admin only; MFA-recent, CSRF-checked) -
//   { id, action: 'approve' | 'dismiss', input, output (micro-USD per million tokens, as shown), reason }: answers one
//   OpenRouter price change that moved by more than half. Approve makes it the price from now on; dismiss keeps the
//   old one. Audited 'ai_price.hold_approved' / 'ai_price.hold_dismissed'. 200 { approved }; 400 invalid /
//   reason_required; 409 ai_price_hold_not_open / ai_price_hold_changed / ai_price_hold_stale (approving a
//   price last checked more than 48 hours ago). The open changes come with GET ../prices.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { parseAiPriceHoldInput, resolveAiPriceHold } from '@/lib/platform/ai-usage';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_settings', mutation: true });
    const input = parseAiPriceHoldInput(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await resolveAiPriceHold(admin, input), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
