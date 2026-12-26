// GET /api/notifications/preferences — the signed-in member's own notification preferences.
//   200 { preferences: [{ event, in_app, email, push }], email_available, push_available,
//         quiet_hours: { enabled, start: "HH:MM", end: "HH:MM", time_zone, allow_mentions },
//         push_preview: { available, enabled, forbidden, can_manage },
//         instant_alerts: true (only while INSTANT_ALERT_EMAIL_ENABLED is on),
//         in_app_fixed: events whose in-app alert is always on; sending false changes nothing (only while INBOX_TEAM_TOOLS_ENABLED is on),
//         failure_summary: true (only while AUTOMATION_FAILURE_SUMMARY_ENABLED is on),
//         message_sound: { enabled, volume } (only while MESSAGE_SOUND_ENABLED is on) }
//   While that switch is on, a member's first load also applies the workspace's default alerts for new members, once.
// PUT /api/notifications/preferences — { preferences: [{ event, in_app, email, push? }], quiet_hours?, push_preview?: boolean }
//   upserts those events (and the quiet hours and preview choice) in one transaction. While
//   PUSH_PREVIEW_ENABLED is off, push_preview is ignored and the view is all false.
//   200 same shape as GET; 400 { error }.
// Any member (viewer and up) manages only their own rows; RLS enforces it.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import type { TenantContext } from '@/lib/db/tenant';
import { IN_APP_FIXED_EVENTS } from '@/lib/inbox/notify';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { failureSummaryEnabled } from '@/lib/automations/failure-summary-flag';
import { instantAlertEmailEnabled } from '@/lib/notifications/alert-settings';
import { loadMessageSoundApplyingDefaults } from '@/lib/notifications/member-alert-defaults';
import { messageSoundEnabled } from '@/lib/notifications/message-sound';
import {
  emailDigestAvailable,
  getNotificationPreferences,
  NotificationPreferenceError,
  parsePreferenceUpdate,
  saveNotificationPreferences,
} from '@/lib/notifications/preferences';
import { getPushPreviewPolicy, pushPreviewEnabled } from '@/lib/notifications/push-preview';
import { formatClock, parseQuietHours, QuietHoursError, type QuietHours } from '@/lib/notifications/quiet-hours';
import { webPushAvailable } from '@/lib/notifications/web-push';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getMemberPreferences, writePushPreview, writeQuietHours } from '@/lib/settings/member-preferences';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

const quietView = (quiet: QuietHours) => ({ ...quiet, start: formatClock(quiet.start), end: formatClock(quiet.end) });

/** Tells the settings page to load the urgent alerts card (v1.3-a); the field is absent while the switch is off. */
const instantView = () => (instantAlertEmailEnabled() ? { instant_alerts: true } : {});

/** The same for the summary of failed automations card (v1.3-d). */
const failureSummaryView = () => (failureSummaryEnabled() ? { failure_summary: true } : {});

/** The events whose in-app switch the settings page shows as always on (A03 236). */
const fixedView = () => (teamToolsEnabled() ? { in_app_fixed: IN_APP_FIXED_EVENTS } : {});

/** The member's message sound (v3.0-g); absent while the switch is off, and when it cannot be read (the page still loads). */
async function soundView(tenant: TenantContext) {
  if (!messageSoundEnabled()) return {};
  try {
    return { message_sound: await loadMessageSoundApplyingDefaults(tenant) };
  } catch {
    console.error('[message-sound] load failed');
    return {};
  }
}

async function previewView(ctx: AccountContext, enabled: boolean) {
  if (!pushPreviewEnabled() || !webPushAvailable()) return { available: false, enabled: false, forbidden: false, can_manage: false };
  return {
    available: true,
    enabled,
    forbidden: await getPushPreviewPolicy(tenantOf(ctx)),
    can_manage: ctx.role === 'owner' || ctx.role === 'admin',
  };
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const tenant = tenantOf(ctx);
    // First, so default alerts applied now are in the same answer.
    const sound = await soundView(tenant);
    const [preferences, member] = await Promise.all([getNotificationPreferences(tenant), getMemberPreferences(tenant)]);
    return NextResponse.json({
      preferences,
      email_available: emailDigestAvailable(),
      push_available: webPushAvailable(),
      quiet_hours: quietView(member.quiet_hours),
      push_preview: await previewView(ctx, member.push_preview),
      ...instantView(),
      ...failureSummaryView(),
      ...fixedView(),
      ...sound,
    }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`notifications:preferences:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const updates = parsePreferenceUpdate(body);
    const rawQuiet = (body as { quiet_hours?: unknown } | null)?.quiet_hours;
    const quiet = rawQuiet === undefined ? null : parseQuietHours(rawQuiet);
    const tenant = tenantOf(ctx);
    const preview = pushPreviewEnabled() ? (body as { push_preview?: unknown } | null)?.push_preview : undefined;
    if (preview !== undefined && typeof preview !== 'boolean')
      throw new NotificationPreferenceError('Push preview must be true or false.');
    const preferences = await saveNotificationPreferences(tenant, updates,
      quiet || preview !== undefined ? async (tx) => {
        if (quiet) await writeQuietHours(tx, ctx.accountId, ctx.userId, quiet);
        if (preview !== undefined) await writePushPreview(tx, ctx.accountId, ctx.userId, preview);
      } : undefined);
    const member = await getMemberPreferences(tenant);
    const sound = await soundView(tenant);
    return NextResponse.json({
      preferences,
      email_available: emailDigestAvailable(),
      push_available: webPushAvailable(),
      quiet_hours: quietView(member.quiet_hours),
      push_preview: await previewView(ctx, member.push_preview),
      ...instantView(),
      ...failureSummaryView(),
      ...fixedView(),
      ...sound,
    }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof NotificationPreferenceError || error instanceof QuietHoursError)
      return NextResponse.json({ error: error.message }, { status: 400 });
    return toErrorResponse(error);
  }
}
