// GET /api/platform/ai/usage?from=YYYY-MM-DD&to=YYYY-MM-DD (super_admin and billing: permission 'ai_usage'; 404 for
//   everyone else and without PLATFORM_DATABASE_URL; MFA-recent) - IST days, both included, at most 367; the last 30
//   days without from/to. 200 { range, total, kinds, keySources, workspaces, models, days }: calls, tokens, cost in
//   micro-USD, calls without a price and AI credits (quarter credits). Ids, names and numbers only. 400 invalid.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { parseUsageRange, platformAiUsageReport } from '@/lib/platform/ai-usage';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'ai_usage' });
    const range = parseUsageRange(new URL(request.url).searchParams);
    if (!range) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await platformAiUsageReport(range), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
