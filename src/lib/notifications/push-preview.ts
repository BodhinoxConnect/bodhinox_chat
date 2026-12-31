/**
 * Push alerts that show the contact's name and message (v1.1-k), behind PUSH_PREVIEW_ENABLED.
 *
 * Off (anything but exactly 'true'): nothing here runs, every push stays payload-free, the settings
 * rows are hidden and stored choices are not changed. On, a member gets previews only when, at send
 * time, their own setting is on (off by default), the workspace does not forbid it, they are still a
 * member, and the chat is visible to them (conversationVisibleSql, evaluated as that member), and only on
 * a device whose signed-in session is still live (push_subscriptions.session_id).
 * Anything else stays the generic alert.
 *
 * Assignments (A03 236) are one push with their number only: never a name, a phone number or a message.
 *
 * The payload is encrypted to the device (web-push.ts). Phone numbers never go into the title, and are
 * masked in the message for members whose numbers are masked. Nothing built here is ever logged.
 */
import { Prisma } from '@prisma/client';

import type { AccountRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getLocaleT, staffEmailLocale } from '@/lib/i18n/email-locale';
import type { Translate } from '@/lib/i18n/translate';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { maskPhonesInText, shouldMask } from '@/lib/inbox/masking';
import { MEMBER_MASK_SQL } from '@/lib/inbox/masking-apply';
import { conversationLink, handoffBodyName } from './emit';
import { safeNotificationLink } from './link';

/** Pushes one member can get per run: one per chat, the rest in one summary. */
export const PUSH_PREVIEW_MAX_PER_RUN = 5;
export const PUSH_PREVIEW_BODY_CHARS = 120;
export const PUSH_PREVIEW_TITLE_CHARS = 80;
/** Well under the 4096-byte push limit; a longer payload is replaced by the generic alert. */
const PAYLOAD_MAX_BYTES = 3000;
const GENERIC_TAG = 'bodhinox-notification';
/** Messages shown in the customer's own words; a tapped button or list row is stored with its title. */
const WORDED_TYPES = ['text', 'interactive', 'story_reply'];
/** What an answer without words is stored as: '[Form]', '[Interactive reply]'. */
const PLACEHOLDER = /^\[[^\]]*\]$/;
const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker', 'location', 'contact'];

/** Alerts that say a customer wrote: their preview is the message itself. */
const MESSAGE_PUSH_EVENTS: readonly string[] = ['assigned_message', 'new_message_any', 'new_lead'];

export function pushPreviewEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PUSH_PREVIEW_ENABLED === 'true';
}

/** What public/sw.js reads from a push. */
export interface PushPayload {
  v: 1;
  /** Empty: the worker uses its own translated title. */
  title: string;
  body: string;
  link: string;
  tag: string;
  /** New messages in the chat; the worker adds it to the title when there is more than one. */
  count: number;
}

export interface PreviewEntry {
  id: string;
  conversationId: string | null;
  event: string;
  createdAt: Date;
  chatCount?: number | null;
}

export interface PreviewGroup {
  conversationId: string;
  /** The newest entry's event. */
  event: string;
  entryIds: string[];
  count: number;
}

/** One group per chat, newest first, and the entries left for one last push: never over the cap together. */
export function groupForPreview(entries: PreviewEntry[], max = PUSH_PREVIEW_MAX_PER_RUN): { previews: PreviewGroup[]; rest: string[] } {
  const groups = new Map<string, PreviewGroup>();
  const rest: string[] = [];
  const newestFirst = [...entries].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  for (const entry of newestFirst) {
    if (!entry.conversationId) {
      rest.push(entry.id);
      continue;
    }
    const group = groups.get(entry.conversationId);
    if (group) {
      group.entryIds.push(entry.id);
      group.count++;
    } else {
      groups.set(entry.conversationId, { conversationId: entry.conversationId, event: entry.event, entryIds: [entry.id], count: 1 });
    }
  }
  const all = [...groups.values()];
  const keep = all.length > max || rest.length ? max - 1 : max;
  return { previews: all.slice(0, keep), rest: [...rest, ...all.slice(keep).flatMap((group) => group.entryIds)] };
}

/** Cut to `max` whole characters (an emoji is never split), with an ellipsis when something was cut. */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join('').trimEnd()}…` : text;
}

/** The alert's text: the customer's message for a new message, the event's own label for anything else. */
export function previewBody(
  event: string,
  message: { content_type: string; content_text: string | null } | null,
  t: Translate,
  tEvents: Translate,
  mask: boolean,
): string {
  if (!MESSAGE_PUSH_EVENTS.includes(event)) {
    const label = tEvents(`${event}.label`);
    // A missing translation comes back as its own key.
    return label.endsWith(`${event}.label`) ? t('newMessage') : label;
  }
  if (!message) return t('newMessage');
  const worded = WORDED_TYPES.includes(message.content_type)
    && !(message.content_type === 'interactive' && PLACEHOLDER.test(message.content_text ?? ''));
  if (!worded) return t(`media.${MEDIA_TYPES.includes(message.content_type) ? message.content_type : 'other'}`);
  const text = (message.content_text ?? '').replace(/\s+/g, ' ').trim();
  return cut(mask ? maskPhonesInText(text) : text, PUSH_PREVIEW_BODY_CHARS) || t('newMessage');
}

export interface PreviewContact {
  name: string | null;
  phone: string | null;
  wa_username: string | null;
  wa_user_id: string | null;
}

/** The contact's real name; a name that is only a number or an id becomes a neutral label, for every member. */
export function previewTitle(contact: PreviewContact, t: Translate): string {
  const name = handoffBodyName(contact);
  return name ? Array.from(maskPhonesInText(name)).slice(0, PUSH_PREVIEW_TITLE_CHARS).join('') : t('someone');
}

export function buildPayload(input: { conversationId: string; title: string; body: string; count: number }): PushPayload {
  return { v: 1, title: input.title, body: input.body, link: conversationLink(input.conversationId), tag: `conv-${input.conversationId}`, count: input.count };
}

export function summaryPayload(count: number, t: Translate): PushPayload {
  return { v: 1, title: '', body: t('summary', { count }), link: '/notifications', tag: GENERIC_TAG, count };
}

/** "12 chats were assigned to you", with the chat's link when it is one. The empty title is the service worker's own. */
export function assignmentPayload(entries: PreviewEntry[], tEvents: Translate): PushPayload {
  const chats = [...new Set(entries.flatMap((entry) => entry.conversationId ?? []))];
  const count = chats.length + entries.reduce((sum, entry) => sum + (entry.conversationId ? 0 : entry.chatCount ?? 1), 0);
  return { v: 1, title: '', body: tEvents('conversation_assigned.alert', { count }), tag: 'bodhinox-assigned', count: 1,
    link: count === 1 && chats.length === 1 ? conversationLink(chats[0]) : '/inbox' };
}

/** The payload as sent, or null (send the generic alert) when its link leaves the app or it is too large. */
export function serializePayload(payload: PushPayload): string | null {
  if (safeNotificationLink(payload.link) === null) return null;
  const json = JSON.stringify(payload);
  return Buffer.byteLength(json, 'utf8') > PAYLOAD_MAX_BYTES ? null : json;
}

export interface PreviewMember {
  role: AccountRole;
  mask: boolean;
  t: Translate;
  tEvents: Translate;
}

/**
 * The member's preview settings, or null when they must get the generic alert: not a member any more,
 * not opted in, or forbidden by the workspace. Runs in the caller's tenant transaction.
 */
export async function loadPreviewMember(tx: TenantTransaction, accountId: string, userId: string): Promise<PreviewMember | null> {
  const [row] = await tx.$queryRaw<{ role: AccountRole; mask_phone_numbers: boolean; push_preview: boolean; forbidden: boolean;
    language: string | null; workspace_language: string | null }[]>`
    SELECT m.role::text AS role, ${Prisma.raw(MEMBER_MASK_SQL)} AS mask_phone_numbers, COALESCE(mp.push_preview, false) AS push_preview,
      COALESCE(s.push_preview_forbidden, false) AS forbidden, mp.language, a.default_language AS workspace_language
    FROM account_memberships m
    JOIN accounts a ON a.id=m.account_id
    LEFT JOIN member_preferences mp ON mp.account_id=m.account_id AND mp.user_id=m.user_id
    LEFT JOIN workspace_inbox_settings s ON s.account_id=m.account_id
    WHERE m.account_id=${accountId}::uuid AND m.user_id=${userId}::uuid`;
  if (!row || row.forbidden || !row.push_preview) return null;
  const locale = staffEmailLocale(row.language, row.workspace_language);
  return { role: row.role, mask: shouldMask(row.role, row), t: getLocaleT(locale, 'PushPreview'), tEvents: getLocaleT(locale, 'NotificationEvents') };
}

/** The member's devices whose signed-in session is still live; only these may show names and messages. */
export async function loadLiveDevices(tx: TenantTransaction, userId: string): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM crm_push_live_devices(${userId}::uuid)`;
  return new Set(rows.map((row) => row.id));
}

export interface VisibleChat extends PreviewContact {
  conversation_id: string;
  content_type: string | null;
  content_text: string | null;
  /** Whether that message was hidden from the team; null without a message. */
  hidden: boolean | null;
}

/**
 * The listed chats this member may see now, each with its contact and the customer's newest message. Runs
 * as the member (their own role), so the one visibility rule applies. A chat not returned is hidden.
 */
export async function loadVisibleChats(
  accountId: string,
  userId: string,
  role: AccountRole,
  conversationIds: string[],
): Promise<Map<string, VisibleChat>> {
  if (!conversationIds.length) return new Map();
  const rows = await withTenant({ accountId, userId, role }, (tx) => tx.$queryRaw<VisibleChat[]>`
    SELECT c.id::text AS conversation_id, ct.name, ct.phone, ct.wa_username, ct.wa_user_id, last.content_type, last.content_text, last.hidden
    FROM conversations c
    JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    LEFT JOIN LATERAL (
      SELECT msg.content_type, msg.content_text, (msg.hidden_at IS NOT NULL) AS hidden FROM messages msg
      WHERE msg.account_id=c.account_id AND msg.conversation_id=c.id AND msg.sender_type='customer'
      ORDER BY msg.created_at DESC, msg.arrival_sequence DESC LIMIT 1) last ON true
    WHERE c.account_id=${accountId}::uuid AND c.id = ANY(${conversationIds}::uuid[])
      AND ${Prisma.raw(conversationVisibleSql('c'))}`, getWorkerPrisma());
  return new Map(rows.map((row) => [row.conversation_id, row]));
}

/** One push to every device of a member: the entries it settles, and its text (none = the generic alert). */
export interface MemberPush {
  entryIds: string[];
  payload?: string;
}

/**
 * The pushes for one member's claimed entries, or null when they get the single generic alert. At most
 * PUSH_PREVIEW_MAX_PER_RUN: assignments and the rest first, then one per visible chat, oldest first, so the newest chat
 * ends on top.
 */
export async function buildMemberPushes(accountId: string, userId: string, entries: PreviewEntry[]): Promise<MemberPush[] | null> {
  const member = await withTenant({ accountId, role: 'owner' }, (tx) => loadPreviewMember(tx, accountId, userId), getWorkerPrisma());
  if (!member) return null;
  const assigned = entries.filter((entry) => entry.event === 'conversation_assigned');
  const { previews, rest } = groupForPreview(entries.filter((entry) => entry.event !== 'conversation_assigned'), PUSH_PREVIEW_MAX_PER_RUN - (assigned.length ? 1 : 0));
  const chats = await loadVisibleChats(accountId, userId, member.role, previews.map((group) => group.conversationId));
  const pushes: MemberPush[] = [];
  for (const group of previews) {
    const chat = chats.get(group.conversationId);
    if (!chat) {
      rest.push(...group.entryIds);
      continue;
    }
    const message = chat.content_type ? { content_type: chat.content_type, content_text: chat.content_text } : null;
    pushes.unshift({
      entryIds: group.entryIds,
      payload: serializePayload(buildPayload({
        conversationId: group.conversationId,
        title: previewTitle(chat, member.t),
        body: previewBody(group.event, message, member.t, member.tEvents, member.mask),
        count: group.count,
      })) ?? undefined,
    });
  }
  if (rest.length)
    pushes.unshift({ entryIds: rest, payload: rest.length > 1 ? serializePayload(summaryPayload(rest.length, member.t)) ?? undefined : undefined });
  if (assigned.length)
    pushes.unshift({ entryIds: assigned.map((entry) => entry.id), payload: serializePayload(assignmentPayload(assigned, member.tEvents)) ?? undefined });
  return pushes;
}

/** Whether this workspace forbids names and messages in push alerts. */
export async function getPushPreviewPolicy(context: TenantContext): Promise<boolean> {
  return withTenant(context, async (tx) => {
    const rows = await tx.$queryRaw<{ push_preview_forbidden: boolean }[]>`
      SELECT push_preview_forbidden FROM workspace_inbox_settings WHERE account_id=${context.accountId}::uuid`;
    return rows[0]?.push_preview_forbidden === true;
  });
}

/** Forbid or allow them (admins and owners; RLS limits the write to them too). */
export async function savePushPreviewPolicy(context: TenantContext, forbidden: boolean): Promise<void> {
  await withTenant(context, (tx) => tx.$executeRaw`
    INSERT INTO workspace_inbox_settings(account_id,push_preview_forbidden) VALUES(${context.accountId}::uuid,${forbidden})
    ON CONFLICT (account_id) DO UPDATE SET push_preview_forbidden=EXCLUDED.push_preview_forbidden`);
}
