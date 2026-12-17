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

/** Codes of POST /api/whatsapp/send where the message may have reached the customer (db_error: sent, not saved). */
const UNCLEAR_CODES: ReadonlySet<unknown> = new Set(['meta_error', 'db_error']);

/**
 * The bubble fields of a refused send, from the route's error body. A Meta code is only sent for a definite
 * refusal, so `meta_error` without one is unclear. Nothing known: {}.
 */
export function sendFailureFields(body: unknown): Pick<Message, 'error_code' | 'failure_reason'> {
  const { code, error, meta_code } = (body ?? {}) as { code?: unknown; error?: unknown; meta_code?: unknown };
  if (typeof meta_code === 'number' && Number.isSafeInteger(meta_code)) return { error_code: meta_code };
  if (UNCLEAR_CODES.has(code)) return { failure_reason: 'outcome_unclear' };
  const own = ownRefusalReasonFor(code ?? error);
  return own ? { failure_reason: own.id } : {};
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
