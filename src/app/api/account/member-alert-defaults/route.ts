// GET /api/account/member-alert-defaults (admins and owners): the default alerts for new members (v3.0-g).
//   200 { defaults: { events: [{ event, in_app, email, push }], sound, sound_volume } | null, since,
//         events: the built-in choice per event, to start from, email_available, push_available }
// PUT (admins and owners): { defaults } in the same shape replaces them, { defaults: null } removes them. Same
//   answer. Writes one audit row (counts only). 400 { error, code: invalid_defaults }.
//   They apply once to members who join later (src/lib/notifications/member-alert-defaults.ts).
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind MESSAGE_SOUND_ENABLED (404 when off, before the
//   session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { defaultPreference } from '@/lib/inbox/notify';
import {
  loadMemberAlertDefaults,
  MemberAlertDefaultsError,
  parseMemberAlertDefaultsInput,
  saveMemberAlertDefaults,
  type StoredMemberAlertDefaults,
} from '@/lib/notifications/member-alert-defaults';
import { messageSoundEnabled } from '@/lib/notifications/message-sound';
import { emailDigestAvailable, visibleNotificationEvents } from '@/lib/notifications/preferences';
import { webPushAvailable } from '@/lib/notifications/web-push';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

const answer = ({ defaults, since }: StoredMemberAlertDefaults) => NextResponse.json({
  defaults,
  since,
  events: visibleNotificationEvents().map((event) => ({ event, ...defaultPreference(event) })),
  email_available: emailDigestAvailable(),
  push_available: webPushAvailable(),
}, { headers });

export async function GET() {
  if (!messageSoundEnabled()) return off();
  try {
    return answer(await loadMemberAlertDefaults(tenantOf(await requireRole('admin'))));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!messageSoundEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`memberAlertDefaults:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const defaults = parseMemberAlertDefaultsInput(await request.json().catch(() => null), visibleNotificationEvents());
    return answer(await saveMemberAlertDefaults(tenantOf(ctx), defaults));
  } catch (error) {
    if (error instanceof MemberAlertDefaultsError)
      return NextResponse.json({ error: error.message, code: error.message }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
