// GET /api/account/alert-settings (any member): which urgent alerts the workspace emails at once:
//   200 { settings: { instant_events }, urgent_events, can_manage, email_available, limits: { per_hour } }
//   (DEFAULT_INSTANT_EVENTS when never saved). Read as the member, under RLS.
// PUT (admins and owners): { instant_events: string[] }, a subset of urgent_events, replaces the list. Same
//   answer. Writes one audit row (event names only). 400 { error, code: invalid_events }.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind INSTANT_ALERT_EMAIL_ENABLED (404 when off,
//   before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  AlertSettingsError,
  INSTANT_EMAIL_HOURLY_CAP,
  instantAlertEmailEnabled,
  loadAlertSettings,
  parseAlertSettingsInput,
  saveAlertSettings,
  URGENT_ALERT_EVENTS,
} from '@/lib/notifications/alert-settings';
import { emailDigestAvailable, visibleNotificationEvents } from '@/lib/notifications/preferences';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

/** Urgent events something can send today. */
function selectableEvents(): string[] {
  const visible: readonly string[] = visibleNotificationEvents();
  return URGENT_ALERT_EVENTS.filter((event) => visible.includes(event));
}

const answer = (events: string[], selectable: string[], role: string) => NextResponse.json({
  settings: { instant_events: events.filter((event) => selectable.includes(event)) },
  urgent_events: selectable,
  can_manage: role === 'owner' || role === 'admin',
  email_available: emailDigestAvailable(),
  limits: { per_hour: INSTANT_EMAIL_HOURLY_CAP },
}, { headers });

export async function GET() {
  if (!instantAlertEmailEnabled()) return off();
  try {
    const ctx = await requireRole('viewer');
    return answer(await loadAlertSettings(tenantOf(ctx)), selectableEvents(), ctx.role);
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!instantAlertEmailEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`alertSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const selectable = selectableEvents();
    const chosen = parseAlertSettingsInput(await request.json().catch(() => null), selectable);
    return answer(await saveAlertSettings(tenantOf(ctx), chosen, selectable), selectable, ctx.role);
  } catch (error) {
    if (error instanceof AlertSettingsError)
      return NextResponse.json({ error: error.message, code: error.message }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
