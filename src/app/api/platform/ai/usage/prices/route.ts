// GET /api/platform/ai/usage/prices (permission 'ai_usage': super_admin and billing) - 200 { prices, missing,
//   holds }: the price in effect now per provider, model and kind (micro-USD per million tokens), the models used in
//   the last 30 days with no price ("price missing"), and the OpenRouter price changes waiting for approval (./holds).
// PUT /api/platform/ai/usage/prices (permission 'ai_settings': super_admin only; MFA-recent, CSRF-checked) -
//   { provider, model, kind, input, output (dollars per million tokens, "0.15"), reason }: a new price from now on.
//   Calls already made keep their stored cost. Audited 'ai_price.changed'. 200 { changed }; 400 invalid /
//   invalid_ai_price / reason_required.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { listAiPriceHolds, listMissingAiPrices, listPlatformAiPrices, parseAiPriceInput, setPlatformAiPrice } from '@/lib/platform/ai-usage';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'ai_usage' });
    const [prices, missing, holds] = await Promise.all([listPlatformAiPrices(), listMissingAiPrices(30), listAiPriceHolds()]);
    return NextResponse.json({ prices, missing, holds }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_settings', mutation: true });
    const input = parseAiPriceInput(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await setPlatformAiPrice(admin, input), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
