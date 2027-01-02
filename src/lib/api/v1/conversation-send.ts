// Stage 5 (5G): POST /api/v1/conversations/{id}/messages sends text to an
// existing conversation on its own channel (WhatsApp or Instagram).
//
// Every send runs under one outbound intent (`api_msg:<request>`, with a
// confirmation `api_confirm:<request>`): with an
// Idempotency-Key the request id is derived from the key id and the header,
// so a repeated request returns the stored outcome and never sends twice; a
// request whose first attempt is still running or ended ambiguously is
// refused as `delivery_uncertain` for a person to check, never re-sent. The
// stored outcome carries a fingerprint of the conversation and text, so a key
// reused for another message is refused (idempotency_mismatch).
//
// Instagram: an API send is an automated message, so the 24-hour window is
// checked before anything is stored (409 window_closed) and again at send
// time with the same instant; a contact who unsubscribed from Instagram
// automation is refused. The message row is stored as 'sending' first and
// settles to sent, failed or unknown (never cleared automatically).
// WhatsApp: the existing send core (window, number, opt-out rules unchanged).
// Message text is never logged.

import { randomUUID } from 'node:crypto';
import type { DataClient } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, dispatchOnceOrUncertain, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';
import { loadSenderConfig, numberErrorText } from '@/lib/whatsapp/sender-config';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { checkInstagramText, loadInstagramTarget, sendInstagramText, type InstagramSendContext, type InstagramTarget } from '@/lib/channels/sender';
import { InstagramError } from '@/lib/instagram/errors';
import { instagramAutomationAllowed } from '@/lib/contacts/channel-consent';
import { apiSendMarker } from '@/lib/reports/message-log-config';
import { digest } from './start-flow';

/** Longest text accepted (WhatsApp's text limit; Instagram's own 1000-byte limit is checked by its sender). */
export const API_TEXT_MAX = 4096;

export interface ApiSent {
  message_id: string;
  provider_message_id: string;
  conversation_id: string;
  channel: 'whatsapp' | 'instagram';
}

export type ApiSendOutcome =
  | { ok: true; sent: ApiSent; replayed: boolean }
  | { ok: false; code: string; status: number; message: string };

/** What the intent stores: the sent ids or a refusal before the provider, plus the request fingerprint. Never the text. */
type Stored =
  | { fingerprint: string; sent: ApiSent }
  | { fingerprint: string; refused: { code: string; status: number; message: string } };

const refuse = (code: string, status: number, message: string): ApiSendOutcome => ({ ok: false, code, status, message });

/** The refusal of an Instagram check, as the public API answers it. */
export function instagramRefusal(error: InstagramError): ApiSendOutcome {
  if (error.code === 'instagram_window_closed') return refuse('window_closed', 409, 'The Instagram messaging window for this conversation is closed.');
  if (error.code === 'not_found') return refuse('not_found', 404, 'Conversation not found');
  if (error.code === 'invalid_request') return refuse('bad_request', 400, 'The text is too long or empty for Instagram');
  return refuse(error.code, error.status >= 500 ? 503 : error.status, 'Instagram cannot take this message now');
}

/** The stored answer of an error raised before Meta was asked, or of Meta's definite refusal; the text of an unknown one is never kept. */
export const refusedUnsent = (error: unknown) => (error instanceof SendMessageError && (error.code !== 'meta_error' || error.metaCode !== null)
  ? { code: error.code, status: error.status, message: error.message }
  : { code: 'internal', status: 500, message: 'Nothing was sent: an internal error came first. Prepare it again.' });

/** The validated text, or null. */
export function apiText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= API_TEXT_MAX ? text : null;
}

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** Backlog 290: the person of a preview for a key that may not read contacts: enough to recognise, not to learn, who it is. */
export const maskedPerson = <T extends { name: string | null; phone: string | null }>(person: T): T => {
  const [first] = new Intl.Segmenter().segment(person.name?.trim() ?? '');
  return { ...person, name: first ? `${first.segment}.` : null, phone: person.phone && `…${person.phone.slice(-4)}` };
};

/**
 * Backlog 290: who a reply in this chat goes to and from which number or account, for its preview, and the state its confirmation is
 * bound to. Refused when the chat cannot be sent to. Writes nothing.
 */
export async function previewConversationText(db: DataClient, accountId: string, conversationId: string) {
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<{ channel: string | null; config: string | null; contact: string; name: string | null; phone: string | null; wa_user_id: string | null }[]>`
    SELECT c.channel, c.whatsapp_config_id::text AS config, t.id::text AS contact, t.name, t.phone, t.wa_user_id
    FROM conversations c JOIN contacts t ON t.account_id=c.account_id AND t.id=c.contact_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid`);
  if (!row) throw new SendMessageError('not_found', 'Conversation not found', 404);
  const channel = row.channel ?? 'whatsapp';
  if (channel === 'instagram') {
    try {
      const { target, username } = await worker(accountId, async (tx) => {
        const loaded = await loadInstagramTarget(tx, accountId, conversationId);
        const [account] = await tx.$queryRaw<{ username: string | null }[]>`SELECT username FROM instagram_accounts
          WHERE account_id=${accountId}::uuid AND id=${loaded.instagramAccountId}::uuid`;
        return { target: loaded, username: account?.username ?? null };
      });
      return { channel, to: { contact_id: row.contact, name: row.name, phone: null }, from: { instagram_account_id: target.instagramAccountId, username },
        state: { channel, contact: row.contact, address: target.igsid, sender: target.igUserId } };
    } catch (error) {
      if (!(error instanceof InstagramError)) throw error;
      const refusal = instagramRefusal(error);
      throw refusal.ok ? error : new SendMessageError(refusal.code, refusal.message, refusal.status);
    }
  }
  if (channel !== 'whatsapp') throw new SendMessageError('channel_not_supported', 'This conversation\'s channel cannot be messaged through the API', 409);
  const target = resolveContactSendTarget(row);
  if (!target) throw new SendMessageError('bad_request', 'Contact has no phone number or WhatsApp user ID', 400);
  const number = await loadSenderConfig(db, accountId, row.config).catch((error: unknown) => {
    throw error instanceof NoNumberError ? new SendMessageError('whatsapp_number_unavailable', numberErrorText(error), 400) : error;
  });
  const [shown] = await worker(accountId, (tx) => tx.$queryRaw<{ display_phone_number: string | null; display_name: string | null }[]>`
    SELECT display_phone_number, display_name FROM whatsapp_config WHERE account_id=${accountId}::uuid AND id=${number.id}::uuid`);
  return { channel, to: { contact_id: row.contact, name: row.name, phone: target.isPhone ? `+${target.target}` : null },
    from: { phone_number_id: number.phone_number_id, display_phone_number: shown?.display_phone_number ?? null, display_name: shown?.display_name ?? null },
    state: { channel, contact: row.contact, address: target.target, sender: number.phone_number_id } };
}

export async function sendApiConversationText(args: {
  db: DataClient; accountId: string; keyId: string; conversationId: string; text: string; idempotencyKey: string | null;
  /** Backlog 290, a send with a confirmation: runs before a first attempt (not before a repeat's stored answer); throwing sends nothing. */
  beforeFirst?: () => Promise<void>;
}): Promise<ApiSendOutcome> {
  const { db, accountId, conversationId, text } = args;
  const conversation = await db.from('conversations').select('id, channel, contact_id').eq('id', conversationId)
    .eq('account_id', accountId).maybeSingle();
  if (conversation.error) throw new Error('Conversation lookup failed');
  const row = conversation.data as { channel?: string | null; contact_id?: string } | null;
  const fingerprint = digest(`${conversationId}:${text}`);
  const request = args.idempotencyKey ? digest(`${args.keyId}:${args.idempotencyKey}`) : randomUUID().replace(/-/g, '');
  const confirmed = args.beforeFirst !== undefined;
  // A confirmed one has the prefix of confirmations.ts: Needs review never frees such a key (review.ts).
  const key = `${confirmed ? 'api_confirm' : 'api_msg'}:${request}`;
  // Erasing a contact deletes the chat: a confirmation that was used still says so, or its 404 would read as "nothing was sent".
  if (!row && confirmed && (await priorIntent(accountId, key))) return confirmationUsed();
  if (!row) return refuse('not_found', 404, 'Conversation not found');
  // Website chat (v1.2-w3) and Messenger (v2.3-f): not sendable through the public API in this version. Refused here,
  // before any outbound intent exists (the same code and status the WhatsApp core answered).
  if (row.channel === 'webchat' || row.channel === 'messenger') return refuse('channel_not_supported', 409, 'This conversation\'s channel cannot be messaged through the API');
  const channel: ApiSent['channel'] = row.channel === 'instagram' ? 'instagram' : 'whatsapp';

  // A repeated Idempotency-Key answers from its intent first: the stored result stays the
  // answer even after the Instagram window closed or the contact opted out since.
  if (args.idempotencyKey) {
    const prior = await priorIntent(accountId, key);
    if (prior) {
      if (prior.status !== 'accepted') return uncertain(409);
      return settled(prior.result, fingerprint, true, confirmed);
    }
  }

  await args.beforeFirst?.();

  let target: InstagramTarget | null = null;
  const ctx: InstagramSendContext = { sender: 'automated', now: new Date() };
  if (channel === 'instagram') {
    if (row.contact_id && !(await instagramAutomationAllowed(accountId, row.contact_id)))
      return refuse('instagram_opted_out', 409, 'The contact unsubscribed from automated Instagram messages');
    try {
      target = await worker(accountId, async (tx) => {
        const loaded = await loadInstagramTarget(tx, accountId, conversationId);
        checkInstagramText(loaded, text, ctx);
        return loaded;
      });
    } catch (error) {
      if (error instanceof InstagramError) return instagramRefusal(error);
      throw error;
    }
  }

  let stored: Stored | null;
  let replayed = true;
  try {
    stored = await (confirmed ? dispatchOnceOrUncertain : dispatchOnce)<Stored>(accountId, key, async () => {
      replayed = false;
      let asked = false;
      const onDispatch = () => { asked = true; };
      try {
        if (target) return { fingerprint, sent: await sendInstagram(accountId, target, text, ctx, onDispatch) };
        const result = await sendMessageToConversation(db, accountId, { conversationId, messageType: 'text', contentText: text, source: 'api', onDispatch });
        return { fingerprint, sent: { message_id: result.messageId, provider_message_id: result.whatsappMessageId, conversation_id: conversationId, channel } };
      } catch (error) {
        // Refused before Meta (window, number, contact): stored as the outcome. A Meta failure may have been delivered.
        if (error instanceof SendMessageError && error.code !== 'meta_error' && error.code !== 'internal' && error.status < 500)
          return { fingerprint, refused: { code: error.code, status: error.status, message: error.message } };
        // Meta's own definite refusal, as for POST /messages: nothing went out.
        if (error instanceof SendMessageError && error.metaCode !== null) return { fingerprint, refused: refusedUnsent(error) };
        // Instagram: the same 4xx rule that marks the message failed in sendInstagram.
        if (isInstagramRefusal(error)) return { fingerprint, refused: { code: 'meta_error', status: 502, message: 'The provider refused the message' } };
        // With a confirmation every other error before Meta is a refusal too: it must not read as "may have been delivered" for ever.
        if (confirmed && !asked) return { fingerprint, refused: refusedUnsent(error) };
        throw error;
      }
    });
  } catch (error) {
    // This attempt's own provider fault is a 502; an earlier attempt still open or ambiguous is a 409.
    if (error instanceof UncertainDispatchError)
      return uncertain(replayed ? 409 : 502);
    throw error;
  }
  return settled(stored, fingerprint, replayed, confirmed);
}

const isInstagramRefusal = (error: unknown) => error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500;

const uncertain = (status: 409 | 502) =>
  refuse('delivery_uncertain', status, 'An earlier attempt with this request may have been delivered; check the conversation before sending again');
/** As confirmations.ts answers it for POST /messages. */
const confirmationUsed = () =>
  refuse('confirmation_used', 409, 'This confirmation was already used. Check whether the message arrived before preparing it again.');

function settled(stored: Stored | null, fingerprint: string, replayed: boolean, confirmed: boolean): ApiSendOutcome {
  // Its answer was erased with the contact, or a person settled it under Needs review ('{}'): it may well have been sent. A
  // confirmation is bound to its request, so it is never "used for a different one".
  if (confirmed && stored?.fingerprint !== fingerprint) return confirmationUsed();
  if (!stored?.fingerprint) return uncertain(409);
  if (stored.fingerprint !== fingerprint)
    return refuse('idempotency_mismatch', 409, 'This Idempotency-Key was already used for a different request.');
  // A client that tries every 5xx again would never stop on a plain key: its repeat is a 409. With a confirmation a repeat is the first answer.
  if ('refused' in stored) return refuse(stored.refused.code, replayed && !confirmed && stored.refused.status >= 500 ? 409 : stored.refused.status, stored.refused.message);
  return { ok: true, sent: stored.sent, replayed };
}

/** The intent an earlier request with this key left (same key format as dispatchOnce), or null. */
async function priorIntent(accountId: string, key: string): Promise<{ status: string; result: Stored | null } | null> {
  const rows = await worker(accountId, (tx) => tx.$queryRaw<{ status: string; result: Stored | null }[]>`
    SELECT status, result FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`}`);
  return rows[0]?.status ? rows[0] : null;
}

/** One Instagram text: the 'sending' row, Meta, then sent / failed / unknown. Runs inside the request's intent. */
async function sendInstagram(accountId: string, target: InstagramTarget, text: string, ctx: InstagramSendContext, onDispatch: () => void): Promise<ApiSent> {
  const marker = apiSendMarker('api');
  const messageId = await worker(accountId, async (tx) => {
    const [inserted] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,
        content_type,content_text,interactive_payload,status)
      VALUES(${accountId}::uuid,${target.conversationId}::uuid,'agent','text',${text},${marker && JSON.stringify(marker)}::jsonb,'sending') RETURNING id::text AS id`;
    return inserted.id;
  });
  const settle = (status: 'failed' | 'unknown') => worker(accountId, (tx) => tx.$executeRaw`UPDATE messages SET status=${status}
    WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND status='sending'`);
  let mid: string;
  onDispatch();
  try {
    mid = (await sendInstagramText(target, text, ctx)).messageId;
  } catch (error) {
    await settle(isInstagramRefusal(error) ? 'failed' : 'unknown');
    throw error;
  }
  await worker(accountId, async (tx) => {
    // The chat before the message, as hiding, editing and erasing one lock them.
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${text}, last_message_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${target.conversationId}::uuid`;
    // An echo of this send processed first holds the same mid; this row is the one kept.
    await tx.$executeRaw`DELETE FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${target.conversationId}::uuid
      AND message_id=${mid} AND id<>${messageId}::uuid AND sender_type='agent' AND interactive_payload->'ig'->>'external_echo'='true'`;
    await tx.$executeRaw`UPDATE messages SET status='sent', message_id=${mid}
      WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND status='sending'`;
  });
  return { message_id: messageId, provider_message_id: mid, conversation_id: target.conversationId, channel: 'instagram' };
}

