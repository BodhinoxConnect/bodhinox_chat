/**
 * Asking a contact for permission to call through the public API (v2.0-g). Server only; the route checks the switches,
 * the key and the demo and paused workspace refusals.
 *
 * Each request runs once under an outbound intent named by the key and its Idempotency-Key: a repeat answers with the
 * stored outcome, a sent request or a refusal alike, and never asks the customer again. An unclear outcome is refused as
 * `delivery_uncertain` for a person to check. The intent holds ids and codes, never the message text.
 */
import { CallError, type CallErrorCode } from '@/lib/calls/errors';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { requestCallPermission, type PermissionMetaClient } from '@/lib/whatsapp/calling/permissions';
import { digest } from './start-flow';

export interface ApiPermissionRequest {
  /** The request's own id. */
  event_id: string;
  message_id: string | null;
  conversation_id: string;
  via: 'freeform' | 'template';
}

type Stored =
  | { fingerprint: string; sent: ApiPermissionRequest }
  | { fingerprint: string; refused: { code: CallErrorCode; status: number } };

export type ApiPermissionOutcome =
  | { ok: true; sent: ApiPermissionRequest }
  | { ok: false; code: string; status: number; message: string };

const MESSAGES: Partial<Record<CallErrorCode, string>> = {
  calling_off: 'Calling is off for the number of this conversation',
  contact_blocked: 'The contact is blocked',
  contact_opted_out: 'The contact opted out of messages',
  no_address: 'The contact has no WhatsApp address',
  already_granted: 'The contact already allows calls',
  limit_24h: 'This contact was asked in the last 24 hours',
  limit_7d: 'This contact was already asked twice in the last 7 days',
  window_closed: 'The 24-hour window is closed and the number has no permission template',
  workspace_blocked: 'Sending from this workspace is paused',
  refused: 'WhatsApp refused the request',
};

const refuse = (code: string, status: number, message: string): ApiPermissionOutcome => ({ ok: false, code, status, message });

export async function requestCallPermissionViaApi(args: {
  accountId: string; keyId: string; conversationId: string; body?: string; idempotencyKey: string;
}, client?: PermissionMetaClient): Promise<ApiPermissionOutcome> {
  const { accountId, conversationId, body } = args;
  const fingerprint = digest(`${conversationId}:${body ?? ''}`);
  let first = false;
  let stored: Stored;
  try {
    stored = await dispatchOnce<Stored>(accountId, `api_call_perm:${digest(`${args.keyId}:${args.idempotencyKey}`)}`, async () => {
      first = true;
      try {
        const sent = await requestCallPermission({ accountId, role: 'owner', conversationId, body, source: 'api' }, client);
        // Null only for an automatic request already made for the same missed call.
        if (!sent) throw new Error('Call permission request was not recorded');
        return { fingerprint, sent: { event_id: sent.eventId, message_id: sent.messageId, conversation_id: conversationId, via: sent.via } };
      } catch (error) {
        // Ours before Meta, or a definite refusal by Meta: nothing reached the customer.
        if (error instanceof CallError) return { fingerprint, refused: { code: error.code, status: error.status } };
        throw error;
      }
    });
  } catch (error) {
    // This attempt's own unclear result is a 502; an earlier one still open or unclear is a 409.
    if (error instanceof UncertainDispatchError)
      return refuse('delivery_uncertain', first ? 502 : 409, 'The contact may already have been asked; check the conversation before asking again');
    throw error;
  }
  if (stored.fingerprint !== fingerprint)
    return refuse('idempotency_mismatch', 409, 'This Idempotency-Key was already used for a different request.');
  if ('sent' in stored) return { ok: true, sent: stored.sent };
  const { code, status } = stored.refused;
  if (code === 'conversation_not_found') return refuse('not_found', 404, 'Conversation not found');
  return refuse(code, status, MESSAGES[code] ?? 'The contact cannot be asked now');
}
