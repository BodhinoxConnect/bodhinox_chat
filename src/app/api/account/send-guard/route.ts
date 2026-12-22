// GET /api/account/send-guard (any member): quiet hours and the weekly limit for automated marketing:
//   200 { settings: { quiet_hours_enabled, quiet_start: 'HH:MM', quiet_end: 'HH:MM', weekly_marketing_limit | null },
//   defaults, limits: { weekly_max }, time_zone (the workspace's), quiet_now (in that zone) }. Read as the member, under RLS.
// PUT (admins and owners): replaces the four settings (all required) and answers the same. One audit row.
//   With quiet hours off, empty or equal times are accepted and the stored ones stay.
//   400 { error, code: invalid_quiet_hours | missing_quiet_start | missing_quiet_end | invalid_limit }.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind SEND_GUARD_ENABLED (404 when off, before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { sendGuardEnabled } from '@/lib/send-guard/flag';
import { quietHoldUntil } from '@/lib/send-guard/guard';
import {
  loadSendGuardSettings,
  parseSendGuardInput,
  saveSendGuardSettings,
  SEND_GUARD_DEFAULTS,
  SendGuardSettingsError,
  sendGuardSettingsJson,
  WEEKLY_LIMIT_MAX,
  type ActiveSendGuard,
} from '@/lib/send-guard/settings';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });
const answer = (guard: ActiveSendGuard) => NextResponse.json({
  settings: sendGuardSettingsJson(guard.settings),
  defaults: sendGuardSettingsJson(SEND_GUARD_DEFAULTS),
  limits: { weekly_max: WEEKLY_LIMIT_MAX },
  time_zone: guard.workspaceZone,
  quiet_now: quietHoldUntil(guard, null, new Date()) !== null,
}, { headers });

export async function GET() {
  if (!sendGuardEnabled()) return off();
  try {
    const ctx = await requireRole('viewer');
    return answer(await loadSendGuardSettings(tenantOf(ctx)));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!sendGuardEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`sendGuard:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const settings = parseSendGuardInput(await request.json().catch(() => null));
    return answer(await saveSendGuardSettings(tenantOf(ctx), settings));
  } catch (error) {
    if (error instanceof SendGuardSettingsError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
