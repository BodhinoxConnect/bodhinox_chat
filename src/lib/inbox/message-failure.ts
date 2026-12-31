/**
 * What a failed chat message shows (v1.3-l): its reason from the failure catalogue, one next step, and
 * whether "Send again" may be offered. Pure and client-safe.
 */
import type { ConversationChannel, Message } from '@/types';
import {
  FAILURE_ACTION_URLS,
  FAILURE_REASONS,
  failureReasonFor,
  ownRefusalReasonFor,
  type FailureAction,
  type FailureReason,
} from '@/lib/whatsapp/failure-reasons';
import { isDeletedMessage } from './deleted-message';
import { isTempMessage } from './optimistic-messages';

/** Codes of POST /api/whatsapp/send where the message may have reached the customer (db_error: sent, not saved;
 * send_uncertain: a 409, Meta's answer to a template on the marketing route was lost). */
const UNCLEAR_CODES: ReadonlySet<unknown> = new Set(['meta_error', 'db_error', 'send_uncertain']);

/**
 * The only 5xx answers that mean "not sent": two refusals made before the Meta call, Instagram switched off,
 * and Instagram's definite rejection (it sends `error: 'meta_error'` and no `code`; its unclear outcome is a 409).
 */
const NOT_SENT_5XX: ReadonlySet<unknown> = new Set(['internal', 'template_malformed', 'instagram_not_enabled', 'meta_error']);

/**
 * The bubble fields of a refused send, from the route's error body and HTTP status. A Meta code is only sent
 * for a definite refusal, so `meta_error` without one is unclear, and so is any other 5xx (a crash after the
 * send, a proxy timeout). `error_title` keeps the route's own words when the catalogue cannot replace them.
 */
export function sendFailureFields(body: unknown, status: number): Pick<Message, 'error_code' | 'failure_reason' | 'error_title'> {
  const { code, error, message, meta_code } =
    (body ?? {}) as { code?: unknown; error?: unknown; message?: unknown; meta_code?: unknown };
  const text = [message, error].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const words = text ? { error_title: text } : {};
  if (typeof meta_code === 'number' && Number.isSafeInteger(meta_code)) return { error_code: meta_code, ...words };
  if (UNCLEAR_CODES.has(code)) return { failure_reason: 'outcome_unclear' };
  const own = ownRefusalReasonFor(code ?? error);
  if (own) return { failure_reason: own.id };
  if (status >= 500 && !NOT_SENT_5XX.has(code ?? error)) return { failure_reason: 'outcome_unclear' };
  return words;
}

/**
 * The route's own words for a send refused just now without a catalogue reason (rate limit, wrong kind of
 * message...), shown in place of "No reason recorded". Null for stored messages.
 */
export function refusalText(message: Message, reason: FailureReason): string | null {
  return reason.id === 'no_code' && isTempMessage(message) ? message.error_title || null : null;
}

/** The codes a refused Messenger send answers with (v2.3-f), each with its words in Inbox.messenger.failure. */
const MESSENGER_FAILURES = [
  'messenger_window_closed', 'messenger_page_disconnected', 'messenger_token_invalid', 'messenger_permission_missing', 'contact_blocked',
  'recipient_unavailable', 'channel_not_supported', 'text_too_long', 'invalid_request', 'unsupported_media', 'file_too_large',
  'media_refused', 'rate_limited', 'meta_error', 'save_failed', 'delivery_uncertain',
] as const;
export type MessengerFailure = (typeof MESSENGER_FAILURES)[number];
const messengerCode = (code: unknown): MessengerFailure | null => MESSENGER_FAILURES.find((known) => known === code) ?? null;

/** The code of a refused Messenger send: `error`, `code` while the switch is off, or our own limit (429 with a sentence). Null: nothing we know. */
export function messengerSendFailure(body: unknown, status: number): MessengerFailure | null {
  const { error, code } = (body ?? {}) as { error?: unknown; code?: unknown };
  return messengerCode(code) ?? messengerCode(error) ?? (status === 429 ? 'rate_limited' : null);
}

/** Why a Messenger message failed, as its row keeps it; a code this page does not know yet reads as Facebook's general refusal. */
export function messengerFailure(message: Pick<Message, 'interactive_payload'>): MessengerFailure | null {
  const failure = (message.interactive_payload as { messenger?: { failure?: unknown } } | null | undefined)?.messenger?.failure;
  return failure ? messengerCode(failure) ?? 'meta_error' : null;
}

/** Why a failed message failed; null for any other status. Only WhatsApp rows carry Meta's code. */
export function messageFailureReason(
  message: Pick<Message, 'status' | 'failure_reason' | 'error_code'>,
  channel: ConversationChannel,
): FailureReason | null {
  if (message.status !== 'failed') return null;
  const own = message.failure_reason;
  if (own && Object.prototype.hasOwnProperty.call(FAILURE_REASONS, own)) return FAILURE_REASONS[own];
  return failureReasonFor(channel === 'whatsapp' ? message.error_code : null);
}

/** True when the message may have been delivered, so it must not be called "not delivered" or sent again. */
export function isUnclearFailure(reason: FailureReason): boolean {
  return reason.id === 'outcome_unclear' || reason.id === 'connection_lost';
}

/**
 * "Send again" only for a team member's WhatsApp text that Meta definitely refused (its code is stored) for a
 * reason that passes with time. Never for an unclear outcome: the customer could get the message twice.
 */
export function canRetryFailedSend(message: Message, reason: FailureReason, channel: ConversationChannel): boolean {
  return channel === 'whatsapp'
    && message.status === 'failed'
    && Number.isInteger(message.error_code)
    && message.sender_type === 'agent'
    && message.content_type === 'text'
    && !!message.content_text?.trim()
    && !isDeletedMessage(message)
    && (reason.retry === 'now' || reason.retry === 'later')
    && !reason.action
    && reason.group !== 'unknown'
    && !isUnclearFailure(reason);
}

/**
 * True when the loaded chat holds a newer message of ours with the same text that went out or may have: the copy of
 * "Send again" after a reload, in another tab or by a teammate. Only a copy that definitely failed leaves it on offer.
 */
export function hasNewerCopy(message: Message, loaded: readonly Message[], channel: ConversationChannel): boolean {
  const text = message.content_text?.trim();
  if (!text) return false;
  const at = Date.parse(message.created_at);
  return loaded.some((m) => {
    if (m.id === message.id || m.sender_type === 'customer' || m.content_type !== 'text' || m.content_text?.trim() !== text || !(Date.parse(m.created_at) > at)) return false;
    const reason = messageFailureReason(m, channel);
    return !reason || isUnclearFailure(reason);
  });
}

/** Fixed pages inside the app for some actions. */
export const FAILURE_ACTION_PATHS: Partial<Record<FailureAction, string>> = {
  open_templates: '/templates',
  reconnect_number: '/settings?tab=whatsapp',
};

export type FailureStep =
  | { kind: 'send_template' }
  | { kind: 'external' | 'internal'; action: FailureAction; href: string };

/** The one next step of a reason in chat, or null. Links come only from the fixed constants. */
export function failureActionFor(
  reason: FailureReason,
  can: { channel: ConversationChannel; canSendTemplate: boolean; canManage: boolean },
): FailureStep | null {
  const { action } = reason;
  if (!action) return null;
  if (action === 'send_template') return can.channel === 'whatsapp' && can.canSendTemplate ? { kind: 'send_template' } : null;
  if (action === 'reconnect_number' && !can.canManage) return null;
  const external = FAILURE_ACTION_URLS[action];
  if (external) return { kind: 'external', action, href: external };
  const internal = FAILURE_ACTION_PATHS[action];
  return internal ? { kind: 'internal', action, href: internal } : null;
}

/** Messages already sent again from this tab, so leaving the chat and coming back does not offer it twice. */
const sentAgain = new Set<string>();
export const wasSentAgain = (messageId: string): boolean => sentAgain.has(messageId);
/** True the first time only: one press, one new message, even for a double click. */
export function claimSendAgain(messageId: string): boolean {
  if (sentAgain.has(messageId)) return false;
  sentAgain.add(messageId);
  return true;
}

/** A press on "Send again": calls `retry` once per message, and only when it may be offered. True when it was called. */
export function sendAgainOnce(
  message: Message, reason: FailureReason, channel: ConversationChannel, retry: (message: Message) => void,
): boolean {
  if (!canRetryFailedSend(message, reason, channel) || !claimSendAgain(message.id)) return false;
  retry(message);
  return true;
}
