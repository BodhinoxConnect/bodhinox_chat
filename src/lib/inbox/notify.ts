import { randomUUID } from 'node:crypto';
import type { TenantTransaction } from '@/lib/db/tenant';
import { instantEmailApplies, NOTIFICATION_INSTANT_EMAIL_JOB } from '@/lib/notifications/alert-settings';
import { chatToolsEnabled } from './chat-tools-flag';

/**
 * In-app notifications and email digest entries for inbox events, respecting
 * each member's notification_preferences. Runs inside the caller's tenant
 * transaction (app role as an agent+, or the worker), so the notification
 * commits or rolls back with the change that caused it.
 *
 * Recipients who are not members of the account are dropped, and so, for a
 * notification about a conversation, are members whose channel list (per-channel
 * team access) does not include its channel. Without a stored
 * preference a member gets in-app notifications and no email, and browser push
 * only for number quality, automation failures and chats the AI handed over with nobody
 * assigned (PUSH_DEFAULT_ON_EVENTS). The two "all chats" events are opt-in: nothing at all
 * without a stored choice (ALL_CHATS_NOTIFICATION_EVENTS). With a dedupe
 * key, a repeated call is a no-op per recipient (unique per account, user and
 * key), for both the in-app row and the email entry.
 *
 * Urgent alerts the workspace sends at once (v1.3-a, notifications/alert-settings.ts) mark the email entry
 * `instant` and queue one inbox.notification_instant_email job in the same transaction; the digest takes
 * whatever that job could not send.
 *
 * A01: while INBOX_CHAT_TOOLS_ENABLED is on, a member who muted the chat gets none of the alerts that say a customer wrote
 * (CHAT_ALERT_EVENTS), on any channel. Mentions, assignments, calls and every other event still arrive.
 *
 * Titles and bodies are stored, never logged.
 */

export const NOTIFICATION_EVENTS = [
  'assigned_message',
  // v1.1-l, opt-in: a customer wrote in a chat that is unassigned or assigned to the member / a contact's
  // first-ever message. Hidden from preferences and never raised while NOTIFY_ALL_CHATS_ENABLED is off.
  'new_message_any',
  'new_lead',
  // A03 (236): a chat was assigned to the member (src/lib/notifications/assignment-alert.ts). Email and push only: the in-app
  // alert is made by the trigger on_conversation_assigned. Hidden and never raised while INBOX_TEAM_TOOLS_ENABLED is off.
  'conversation_assigned',
  'mention',
  'sla_breach',
  'campaign_finished',
  'template_rejected',
  'number_quality',
  'appointment_booked',
  'appointment_cancelled',
  'appointment_rescheduled',
  'appointment_no_show',
  'automation_notice',
  'webhook_disabled',
  // A workspace reached 80% or 100% of a finite plan limit (src/lib/billing/usage-alerts.ts).
  'usage_limit',
  // Khaga Support: the support team changed the requester's ticket (queued, assigned, replied, waiting, resolved).
  // Sent by the support link to the requester only, with no message text.
  'support_update',
  // A flow run or automation failed (src/lib/notifications/failure-alerts.ts).
  'flow_failed',
  // The AI handed a chat to the team and nobody is assigned (src/lib/inbox/handoff-reminder.ts).
  'handoff_unassigned',
  // v2.0-a WhatsApp calling: a call is ringing / an inbound call ended unanswered. Sent to the conversation's
  // assignee, or to members with access to the number; ids, a fixed title and the contact's name only.
  // Hidden from preferences while WHATSAPP_CALLING_ENABLED is off.
  'incoming_call',
  'missed_call',
  // v1.3-b: Meta approved a template that was in review, or campaigns waiting for it started
  // (src/lib/notifications/template-approved.ts). Hidden and never raised while TEMPLATE_APPROVAL_AUTOSEND_ENABLED is off.
  'template_approved',
  // The workspace's own AI key keeps failing (src/lib/ai/workspace-key-alert.ts).
  'ai_key_failing',
  // v1.3-d: the daily or weekly count of failed automations (src/lib/automations/failure-summary.ts). Hidden while its switch is off.
  'automation_summary',
  // v1.3-h: a reminder set on a task is due (src/lib/tasks/reminders.ts). Hidden and never raised while TASKS_ON_LEADS_ENABLED is off.
  'task_due',
  // v3.4-a: a contact's lead score reached the hot line, once in 7 days (src/lib/ai/assess/hot-lead.ts). Hidden and never raised while
  // AI_HOT_LEADS_ENABLED is off.
  'hot_lead',
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** notifications.type for each event; number quality reuses the health alert type, usage alerts the billing type. */
export const NOTIFICATION_TYPE_BY_EVENT: Record<NotificationEvent, string> = {
  assigned_message: 'assigned_message',
  new_message_any: 'new_message_any',
  new_lead: 'new_lead',
  conversation_assigned: 'conversation_assigned',
  mention: 'mention',
  sla_breach: 'sla_breach',
  campaign_finished: 'campaign_finished',
  template_rejected: 'template_rejected',
  number_quality: 'whatsapp_number_health',
  appointment_booked: 'appointment_booked',
  appointment_cancelled: 'appointment_cancelled',
  appointment_rescheduled: 'appointment_rescheduled',
  appointment_no_show: 'appointment_no_show',
  automation_notice: 'automation_notice',
  webhook_disabled: 'webhook_disabled',
  usage_limit: 'billing',
  support_update: 'support_update',
  flow_failed: 'flow_failed',
  handoff_unassigned: 'handoff_unassigned',
  incoming_call: 'incoming_call',
  missed_call: 'missed_call',
  template_approved: 'template_approved',
  ai_key_failing: 'ai_key_failing',
  automation_summary: 'automation_summary',
  task_due: 'task_due',
  hot_lead: 'hot_lead',
};

/** Events whose in-app alert cannot be turned off (made by a database trigger that asks no preference). */
export const IN_APP_FIXED_EVENTS: readonly NotificationEvent[] = ['conversation_assigned'];

export const CALL_NOTIFICATION_EVENTS = ['incoming_call', 'missed_call'] as const satisfies readonly NotificationEvent[];

/** Opt-in events: a member with no stored choice gets nothing, on any channel (notifications/all-chats.ts). */
export const ALL_CHATS_NOTIFICATION_EVENTS = ['new_message_any', 'new_lead'] as const satisfies readonly NotificationEvent[];

/** The alerts that say a customer wrote; notifications.type and the queues' event are the same words. A muted chat holds back only these. */
export const CHAT_ALERT_EVENTS = ['assigned_message', 'new_message_any', 'new_lead'] as const satisfies readonly NotificationEvent[];

export const DEFAULT_NOTIFICATION_PREFERENCE = { in_app: true, email: false, push: false } as const;

/** Events whose browser push is on for a member who has not chosen (a stored choice always wins). */
export const PUSH_DEFAULT_ON_EVENTS: readonly NotificationEvent[] = ['number_quality', 'flow_failed', 'handoff_unassigned'];

/** The preference a member has for an event they never saved. */
export function defaultPreference(event: NotificationEvent): { in_app: boolean; email: boolean; push: boolean } {
  if ((ALL_CHATS_NOTIFICATION_EVENTS as readonly string[]).includes(event)) return { in_app: false, email: false, push: false };
  return { ...DEFAULT_NOTIFICATION_PREFERENCE, push: PUSH_DEFAULT_ON_EVENTS.includes(event) };
}
export const MAX_NOTIFICATION_RECIPIENTS = 200;

export interface CreateNotificationInput {
  accountId: string;
  userIds: string[];
  event: NotificationEvent;
  title: string;
  body?: string | null;
  /** In-app path such as "/inbox?c=<id>"; must start with a single "/". */
  link?: string | null;
  dedupeKey?: string | null;
  /** The member who caused it; never notified about their own action. */
  actorUserId?: string | null;
  conversationId?: string | null;
  contactId?: string | null;
  whatsappConfigId?: string | null;
  /** Recipients who get no in-app row for this one (email and push still follow their choices). */
  skipInAppUserIds?: string[];
  /** How many chats this one alert is about, when several (assignment alerts); the push says the number. */
  chatCount?: number | null;
  /**
   * Email recipients whose email choice is off too. Honoured only when the instant email applies (phone-app disconnect
   * warning). The entries are marked forced, so the email choice read again at send time does not drop them.
   */
  forceEmail?: boolean;
  /**
   * A04 (197): these recipients asked for this one by email. It is emailed at once whatever their email choice and the workspace's
   * list of urgent events, still within the hourly limit and quiet hours of instant-email.ts. Only where email works on the server.
   */
  emailNow?: boolean;
}

export interface CreateNotificationResult {
  /** Members who got a new in-app notification. */
  inApp: string[];
  /** Members who got a new email digest entry. */
  emailQueued: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINK = /^\/[^/\\]/;

function optionalUuid(value: string | null | undefined, field: string): string | null {
  if (value == null) return null;
  if (!UUID.test(value)) throw new Error(`Invalid notification ${field}`);
  return value;
}

/** Validate a link for notifications.link (relative in-app paths only). */
export function isNotificationLink(link: unknown): link is string {
  return typeof link === 'string' && link.length <= 500 && LINK.test(link);
}

export async function createNotification(
  tx: TenantTransaction,
  input: CreateNotificationInput,
): Promise<CreateNotificationResult> {
  if (!UUID.test(input.accountId)) throw new Error('Invalid notification account');
  if (!(NOTIFICATION_EVENTS as readonly string[]).includes(input.event)) throw new Error('Invalid notification event');
  const title = input.title.trim().slice(0, 200);
  if (!title) throw new Error('Notification title is required');
  const body = input.body?.trim().slice(0, 1000) || null;
  const link = input.link ?? null;
  if (link !== null && !isNotificationLink(link)) throw new Error('Invalid notification link');
  const dedupeKey = input.dedupeKey ?? null;
  if (dedupeKey !== null && (!dedupeKey || dedupeKey.length > 200)) throw new Error('Invalid notification dedupe key');
  const actor = optionalUuid(input.actorUserId, 'actor');
  const conversationId = optionalUuid(input.conversationId, 'conversation');
  const contactId = optionalUuid(input.contactId, 'contact');
  const configId = optionalUuid(input.whatsappConfigId, 'number');

  let userIds = [...new Set(input.userIds)].filter((id) => UUID.test(id) && id !== actor);
  if (userIds.length > MAX_NOTIFICATION_RECIPIENTS) throw new Error('Too many notification recipients');
  const result: CreateNotificationResult = { inApp: [], emailQueued: [] };
  if (userIds.length && conversationId && (CHAT_ALERT_EVENTS as readonly string[]).includes(input.event) && chatToolsEnabled()) {
    // New-message alerts are raised on the worker role, which may read every member's row; the app role sees only its own.
    const muted = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM conversation_member_state
      WHERE account_id=${input.accountId}::uuid AND conversation_id=${conversationId}::uuid
        AND user_id = ANY(${userIds}::uuid[]) AND muted_at IS NOT NULL`;
    const skip = new Set(muted.map((row) => row.user_id));
    userIds = userIds.filter((id) => !skip.has(id.toLowerCase()));
  }
  if (!userIds.length) return result;

  const recipients = await tx.$queryRaw<{ user_id: string; in_app: boolean; email: boolean; push?: boolean }[]>`
    SELECT m.user_id::text AS user_id,
      COALESCE(p.in_app, ${defaultPreference(input.event).in_app}) AS in_app,
      COALESCE(p.email, ${DEFAULT_NOTIFICATION_PREFERENCE.email}) AS email,
      COALESCE(p.push, ${defaultPreference(input.event).push}) AS push
    FROM account_memberships m
    LEFT JOIN notification_preferences p
      ON p.account_id=m.account_id AND p.user_id=m.user_id AND p.event=${input.event}
    WHERE m.account_id=${input.accountId}::uuid AND m.user_id = ANY(${userIds}::uuid[])
      -- About a conversation: only members who may see its channel (per-channel team access).
      AND (${conversationId}::uuid IS NULL OR EXISTS (SELECT 1 FROM conversations c
        WHERE c.account_id=m.account_id AND c.id=${conversationId}::uuid
          AND member_channel_allows(c.account_id, m.user_id, m.role, c.channel, c.whatsapp_config_id, c.instagram_account_id, c.messenger_page_id)))
    ORDER BY m.user_id`;

  const emailNow = input.emailNow === true;
  const instant = emailNow || (recipients.some((r) => r.email || input.forceEmail) && await instantEmailApplies(tx, input.accountId, input.event));
  const forced = instant && (emailNow || input.forceEmail === true);
  let instantQueued = false;
  const type = NOTIFICATION_TYPE_BY_EVENT[input.event];
  for (const recipient of recipients) {
    let notificationId: string | null = null;
    if (recipient.in_app && !input.skipInAppUserIds?.includes(recipient.user_id)) {
      // The id is generated here: the app role cannot read another member's
      // notification back, so RETURNING is not available.
      const id = randomUUID();
      const inserted = await tx.$executeRaw`
        INSERT INTO notifications(id,account_id,user_id,type,conversation_id,contact_id,actor_user_id,
          whatsapp_config_id,title,body,link,dedupe_key)
        VALUES(${id}::uuid,${input.accountId}::uuid,${recipient.user_id}::uuid,${type},${conversationId}::uuid,
          ${contactId}::uuid,${actor}::uuid,${configId}::uuid,${title},${body},${link},${dedupeKey})
        ON CONFLICT DO NOTHING`;
      // Already notified for this dedupe key: the email entry was handled then.
      if (!inserted) continue;
      notificationId = id;
      result.inApp.push(recipient.user_id);
    }
    if (recipient.email || forced) {
      const queued = await tx.$executeRaw`
        INSERT INTO notification_email_queue(account_id,user_id,event,notification_id,title,body,link,dedupe_key,instant,forced)
        VALUES(${input.accountId}::uuid,${recipient.user_id}::uuid,${input.event},${notificationId}::uuid,
          ${title},${body},${link},${dedupeKey},${instant},${forced})
        ON CONFLICT DO NOTHING`;
      if (queued) result.emailQueued.push(recipient.user_id);
      if (queued && instant) instantQueued = true;
    }
    // Browser push, sent by the worker (push-delivery.ts), which applies quiet hours and, for members who
    // opted in, builds the alert's text at send time. Nothing here leaves the database.
    if (recipient.push) {
      await tx.$executeRaw`
        INSERT INTO notification_push_queue(account_id,user_id,event,notification_id,dedupe_key,conversation_id,chat_count)
        VALUES(${input.accountId}::uuid,${recipient.user_id}::uuid,${input.event},${notificationId}::uuid,${dedupeKey},
          ${conversationId}::uuid,${input.chatCount ?? null}::integer)
        ON CONFLICT DO NOTHING`;
    }
  }
  // No dedupe key: one could attach these entries to a job that already ran. A job with nothing to claim is a no-op.
  if (instantQueued)
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,max_attempts)
      VALUES(${NOTIFICATION_INSTANT_EMAIL_JOB},${input.accountId}::uuid,'{}'::jsonb,3)`;
  return result;
}
