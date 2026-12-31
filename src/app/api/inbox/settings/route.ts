// GET /api/inbox/settings (any member) — the workspace's inbox settings:
//   200 { settings: { timezone, working_hours, away_message_enabled, away_message,
//   auto_resolve_after_hours, sla_first_response_minutes, instagram_away_message_enabled }, read_receipts_available,
//   message_delete_available, workload_routing_available, resolve_handback_available, resolve_summary_available,
//   working_hours_v2_available }
//   (defaults when never saved).
// PUT /api/inbox/settings (admins and owners) — replaces them with the same shape;
//   instagram_away_message_enabled is optional (absent keeps it; it needs the away text).
//   Stage 5: agent_reply_pause_minutes (1-10080 or null = until resumed), auto_assign_mode
//   (off | basic | rules) and agent_visibility (all | assigned_or_team | assigned) are optional too
//   (absent keeps the stored value). v1.1-d: handoff_reminder_minutes (integer 0-1440, 0 = off;
//   minutes before one reminder about an AI handoff nobody took) is optional the same way.
//   v1.3-q: send_read_receipts (boolean) is optional the same way, and ignored while READ_RECEIPTS_ENABLED
//   is off; both answers carry read_receipts_available, that switch.
//   left-c: keep_customer_deleted_messages (boolean) is optional the same way, and ignored while
//   WHATSAPP_MESSAGE_DELETE_ENABLED is off; both answers carry message_delete_available, that switch.
//   ie-c: auto_assign_method (round_robin | fewest_open) is optional the same way, and ignored while
//   ROUTING_WORKLOAD_ENABLED is off; both answers carry workload_routing_available, that switch.
//   v3.0-a: resolve_handback_enabled and resolve_summary_enabled (booleans) are optional the same way, each ignored
//   while RESOLVE_HANDBACK_ENABLED / RESOLVE_SUMMARY_ENABLED is off; both answers carry the two switches.
//   v3.0-c: away_reply_mode (customer | note: who gets the away text) is optional the same way, and ignored while
//   WORKING_HOURS_V2_ENABLED is off; both answers carry working_hours_v2_available, that switch.
//   v3.0-d: auto_contact_owner (the assignee becomes the owner of a contact without one) is optional the same way, and
//   ignored while CONTACT_OWNER_AUTO_ENABLED is off; both answers carry contact_owner_auto_available, that switch.
//   A04, while INBOX_CLOSE_TOOLS_ENABLED is on (off: absent from both answers and ignored): auto_resolve_after_minutes
//   (10-43200, or null = the hours count; a changed value also sets the hours, rounded up; absent or unchanged while the
//   hours change clears it, so an older screen's hours count) and
//   close_reason_mode (off | ask | compulsory; compulsory needs an active reason, /api/inbox/close-reasons). The answers
//   then carry close_tools_available: true.
//   A04, while INBOX_RULES_ENABLED is on (off: absent from both answers and ignored): instagram_quiet_messages, a list of
//   story_mention | story_emoji | shared_post (absent keeps it, [] = every message opens a chat). The answers then carry
//   inbox_rules_available: true.
//   A03, while INBOX_TEAM_TOOLS_ENABLED is on (off: absent from both answers and ignored): route_to_contact_owner (boolean,
//   absent keeps it; a change is audited), new chats go to the contact's owner before the assignment rules, and
//   show_agent_name (boolean, the same way), WhatsApp text replies written by a member start with the name customers see
//   (/api/account/preferences/customer-name). The answers then carry team_tools_available: true.
//   A04, while INBOX_WAIT_REPLY_ENABLED is on (off: absent from both answers and ignored), the holding reply, each key optional
//   (absent keeps it): wait_reply_whatsapp_enabled, wait_reply_instagram_enabled, wait_reply_sooner_when_offline,
//   wait_reply_later_in_chat (booleans), wait_reply_text (1-300 characters, at most 1000 bytes, no {{ }}; blank or null clears it) and
//   wait_reply_minutes (5-720 or null). A channel that is on needs a text and minutes (wait_reply_incomplete). The answers then carry
//   wait_reply_available: true and wait_reply_suggestion, a text in the workspace's language for the screen to offer; it is never sent by itself.
//   v3.2-b: agent_visibility 'assigned' is ignored (the stored value stays) while TEAM_LEADS_ENABLED is off; both answers
//   carry team_leads_available, that switch. A workspace that already saved it keeps it, and may choose another value.
//   CSRF/mutation origin is enforced by src/proxy.ts.
//   200 { settings, the same *_available switches }; 400 { error, code } with code invalid_timezone | invalid_working_hours |
//   invalid_away_message | invalid_auto_resolve | invalid_sla | invalid_pause |
//   invalid_assignment | invalid_visibility | invalid_handoff_reminder |
//   invalid_read_receipts | invalid_keep_deleted | invalid_assignment_method |
//   invalid_resolve_handback | invalid_resolve_summary | invalid_away_mode | invalid_contact_owner_auto |
//   invalid_auto_resolve_minutes | invalid_close_reason_mode | close_reason_needed |
//   invalid_quiet_messages | invalid_route_to_contact_owner | invalid_show_agent_name |
//   invalid_wait_reply | invalid_wait_reply_text | invalid_wait_reply_minutes | wait_reply_incomplete.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { contactOwnerAutoEnabled } from '@/lib/contacts/owner-auto';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { getLocaleT, workspaceEmailLocale } from '@/lib/i18n/email-locale';
import { getT } from '@/lib/i18n/translate';
import { messageDeleteEnabled } from '@/lib/inbox/deleted-message';
import { workingHoursV2Enabled } from '@/lib/inbox/hours';
import {
  InboxSettingsError,
  loadInboxSettings,
  parseInboxSettingsInput,
  saveInboxSettings,
} from '@/lib/inbox/inbox-settings';
import { closeToolsEnabled, inboxRulesEnabled, resolveHandbackEnabled, resolveSummaryEnabled, waitReplyEnabled } from '@/lib/inbox/resolve-flags';
import { workloadRoutingEnabled } from '@/lib/inbox/routing';
import { teamToolsEnabled } from '@/lib/inbox/team-tools';
import { teamLeadsEnabled } from '@/lib/teams/teams';
import { readReceiptsEnabled } from '@/lib/whatsapp/read-receipts';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.inboxSettings');
const headers = { 'Cache-Control': 'private, no-store' };
const available = () => ({ read_receipts_available: readReceiptsEnabled(), message_delete_available: messageDeleteEnabled(), workload_routing_available: workloadRoutingEnabled(),
  resolve_handback_available: resolveHandbackEnabled(), resolve_summary_available: resolveSummaryEnabled(),
  working_hours_v2_available: workingHoursV2Enabled(), contact_owner_auto_available: contactOwnerAutoEnabled(), team_leads_available: teamLeadsEnabled(),
  ...(closeToolsEnabled() ? { close_tools_available: true } : {}), ...(inboxRulesEnabled() ? { inbox_rules_available: true } : {}),
  ...(teamToolsEnabled() ? { team_tools_available: true } : {}) });
/** The text the screen offers for the holding reply, in the workspace's language. */
const suggestion = async (tenant: TenantContext) => waitReplyEnabled()
  ? { wait_reply_available: true, wait_reply_suggestion: getLocaleT(await withTenant(tenant, (tx) => workspaceEmailLocale(tx, tenant.accountId)), 'InboxWaitReply')('suggestion') } : {};

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    return NextResponse.json({ settings: await loadInboxSettings(tenantOf(ctx)), ...available(), ...await suggestion(tenantOf(ctx)) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`inboxSettings:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const settings = parseInboxSettingsInput(await request.json().catch(() => null));
    if (!readReceiptsEnabled()) delete settings.send_read_receipts;
    if (!messageDeleteEnabled()) delete settings.keep_customer_deleted_messages;
    if (!workloadRoutingEnabled()) delete settings.auto_assign_method;
    if (!resolveHandbackEnabled()) delete settings.resolve_handback_enabled;
    if (!resolveSummaryEnabled()) delete settings.resolve_summary_enabled;
    if (!workingHoursV2Enabled()) delete settings.away_reply_mode;
    if (!contactOwnerAutoEnabled()) delete settings.auto_contact_owner;
    if (!teamLeadsEnabled() && settings.agent_visibility === 'assigned') delete settings.agent_visibility;
    const saved = await saveInboxSettings(tenantOf(ctx), settings);
    // The public shop shows its dates in the workspace time zone: drop its cached pages.
    revalidateShop(ctx.accountId);
    return NextResponse.json({ settings: saved, ...available(), ...await suggestion(tenantOf(ctx)) }, { headers });
  } catch (error) {
    if (error instanceof InboxSettingsError)
      return NextResponse.json({ error: t(error.code), code: error.code }, { status: 400 });
    return toErrorResponse(error);
  }
}
