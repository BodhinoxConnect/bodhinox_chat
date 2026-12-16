// GET /api/platform/ai/usage/alert?days=1|7|14|31 (permission 'ai_usage': super_admin and billing) - 200 { dailyMicroUsd
//   (null when off), updatedBy, updatedAt, days, workspaces }: the workspaces whose AI cost on one IST day in the last
//   `days` days (default 7) went above the threshold.
// PUT /api/platform/ai/usage/alert (permission 'ai_settings': super_admin only; MFA-recent, CSRF-checked) -
//   { daily: dollars per workspace per day ("25") or null to turn it off, reason }. Audited 'ai_cost_alert.changed'.
//   200 { changed }; 400 invalid / invalid_ai_cost_alert / reason_required.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { ALERT_DAYS, getAiCostAlert, parseAiCostAlertInput, setAiCostAlert } from '@/lib/platform/ai-usage';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'ai_usage' });
    const raw = new URL(request.url).searchParams.get('days');
    const days = raw === null ? 7 : Number(raw);
    if (!(ALERT_DAYS as readonly number[]).includes(days)) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await getAiCostAlert(days), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_settings', mutation: true });
    const input = parseAiCostAlertInput(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await setAiCostAlert(admin, input), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
