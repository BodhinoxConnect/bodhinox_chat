// Sending from a Facebook Page (v2.3-f): the one place a Messenger message is checked and made.
//
//   1. checkMessengerSend(tx, send) in a WORKER transaction, before anything is recorded. It throws MessengerError.
//   2. sendMessengerMessage(send) inside dispatchOnceOrUncertain. It reads and checks everything again, because the window can close and
//      a Page can be disconnected in between; a refusal here is a MessengerNotSentError, so the intent is failed, not unknown.
// Everything comes from the chat's row: its Page, the token (readable by the worker only) and the person's id on that Page. Meta's
// refusal of the token or a permission is noted on the Page, so the next send is refused before Meta. Logs have Meta's codes only.
import type { TenantTransaction } from '@/lib/db/tenant';
import { asWorker, readToken } from '@/lib/instagram/connection';
import { buttonTemplateFits, genericTemplateFits } from '@/lib/instagram/graph-limits';
import { isMetaDmRefusal, isMetaThrottle, isMetaTokenInvalid, metaErrorCode } from '@/lib/instagram/graph';
import { NotDispatchedError } from '@/lib/jobs/not-dispatched';
import { isPermissionRefusal } from '@/lib/meta/page-subscription';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { MESSENGER_LIMITS, messengerEnabled, messengerHumanAgentEnabled } from './config';
import { MessengerError, type MessengerErrorCode } from './errors';
import { sendMessage, type MessengerContent } from './graph';
import { messengerQuickRepliesFit } from './limits';
import { messengerWindow, type MessengerSender } from './window';

export interface MessengerSend {
  accountId: string;
  conversationId: string;
  sender: MessengerSender;
  /** Who sends: a member without the chat's Page gets not_found. Left out by automatic senders. */
  member?: { userId: string; role: string };
  content: MessengerContent;
  /** Meta's mid of the message that is quoted (quotableMid). */
  replyToMid?: string;
}

interface Ready { messengerPageId: string; pageId: string; psid: string; tokenEnc: string; token: string; humanAgentTag: boolean }

/** Refused in the send itself, before Meta was asked. */
export class MessengerNotSentError extends NotDispatchedError {
  constructor(readonly code: MessengerErrorCode) {
    super(`Messenger: ${code}`);
    this.name = 'MessengerNotSentError';
  }
}

/** Meta refused the permission of a send with the Human Agent tag: without it the time to answer this chat is over. */
class HumanAgentRefusedError extends MetaApiError {}

interface TargetRow {
  allowed: boolean; messenger_page_id: string; page_id: string; status: string; page_token_enc: string | null;
  psid: string | null; blocked_at: Date | null; last_customer_at: Date | null;
}

export async function checkMessengerSend(tx: TenantTransaction, send: MessengerSend, now: Date = new Date()): Promise<Ready> {
  if (!messengerEnabled()) throw new MessengerError('channel_not_supported');
  const { accountId, conversationId, member, content } = send;
  const [row] = await tx.$queryRaw<TargetRow[]>`
    SELECT ${member?.userId ?? null}::uuid IS NULL OR member_channel_allows(c.account_id, ${member?.userId ?? null}::uuid, ${member?.role ?? null}::text,
        c.channel, c.whatsapp_config_id, c.instagram_account_id, c.messenger_page_id) AS allowed,
      p.id::text AS messenger_page_id, p.page_id, p.status, p.page_token_enc, ct.blocked_at,
      (SELECT i.external_id FROM contact_channel_identities i WHERE i.account_id=c.account_id AND i.contact_id=c.contact_id
        AND i.channel='messenger' AND i.messenger_page_id=c.messenger_page_id ORDER BY i.created_at, i.id LIMIT 1) AS psid,
      (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer') AS last_customer_at
    FROM conversations c
    JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    JOIN messenger_pages p ON p.account_id=c.account_id AND p.id=c.messenger_page_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='messenger'`;
  if (!row?.allowed) throw new MessengerError('not_found');
  if (row.blocked_at) throw new MessengerError('contact_blocked');
  if (row.status === 'disconnected' || !row.page_token_enc) throw new MessengerError('messenger_page_disconnected');
  const token = readToken({ access_token_enc: row.page_token_enc });
  if (row.status === 'token_invalid' || !token) throw new MessengerError('messenger_token_invalid');
  if (row.status !== 'active') throw new MessengerError('messenger_permission_missing');
  // No identity: the person was unlinked from this contact, so nobody can be answered here.
  if (!row.psid || !/^\d{1,32}$/.test(row.psid)) throw new MessengerError('recipient_unavailable');
  const window = messengerWindow({ lastCustomerAt: row.last_customer_at, sender: send.sender, humanAgentEnabled: messengerHumanAgentEnabled(), now });
  if (!window) throw new MessengerError('messenger_window_closed');
  if ('text' in content) {
    if (!content.text.trim()) throw new MessengerError('invalid_request');
    if (content.text.length > (content.buttons ? MESSENGER_LIMITS.buttonTextChars : MESSENGER_LIMITS.textChars)) throw new MessengerError('text_too_long');
    if ((content.quickReplies && !messengerQuickRepliesFit(content.quickReplies)) || (content.buttons && !buttonTemplateFits(content.text, content.buttons)))
      throw new MessengerError('invalid_request');
  } else if ('cards' in content) {
    if (!genericTemplateFits(content.cards)) throw new MessengerError('invalid_request');
  } else if (!content.url.startsWith('https://')) throw new MessengerError('unsupported_media');
  return { messengerPageId: row.messenger_page_id, pageId: row.page_id, psid: row.psid, tokenEnc: row.page_token_enc, token, humanAgentTag: window.humanAgentTag };
}

export async function sendMessengerMessage(send: MessengerSend): Promise<{ messageId: string }> {
  const ready = await asWorker(send.accountId, (tx) => checkMessengerSend(tx, send)).catch((error: unknown) => {
    // Nothing has been asked of Meta yet, also when it was the database that failed.
    throw new MessengerNotSentError(error instanceof MessengerError ? error.code : 'save_failed');
  });
  try {
    return await sendMessage(ready.pageId, ready.token, ready.psid, send.content, { humanAgentTag: ready.humanAgentTag, replyToMid: send.replyToMid });
  } catch (error) {
    if (error instanceof MetaApiError) {
      console.error('[messenger] send refused', JSON.stringify({ status: error.httpStatus, code: metaErrorCode(error), trace: error.fbtraceId }));
      // It may be the tag alone that is refused, so it says nothing about the Page: a send inside the 24 hours will.
      if (ready.humanAgentTag && messengerRefusal(error) === 'messenger_permission_missing') throw new HumanAgentRefusedError(error.message, error);
      await notePage(send.accountId, ready, error);
    }
    throw error;
  }
}

/** Marks the Page when Meta refuses its token or the messaging permission; "Check now" or a new login lifts it. Never hides Meta's answer. */
async function notePage(accountId: string, ready: Ready, error: MetaApiError): Promise<void> {
  const refusal = messengerRefusal(error);
  const status = refusal === 'messenger_token_invalid' ? 'token_invalid' : refusal === 'messenger_permission_missing' ? 'permission_missing' : null;
  if (!status) return;
  // Only while the Page still has the token that was used: a login meanwhile brought a new one.
  await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE messenger_pages SET status=${status}, last_error_code=${metaErrorCode(error)?.slice(0, 32) ?? null}
    WHERE account_id=${accountId}::uuid AND id=${ready.messengerPageId}::uuid AND page_token_enc=${ready.tokenEnc} AND status<>'disconnected'`)
    .catch(() => console.error('[messenger] Page state not saved'));
}

const WINDOW_CLOSED = new Set([2018278, 2534022, 2018065]);
const MEDIA_REFUSED = new Set([2018008, 2018047, 2018109, 2018294]);

/** Meta's refusal in one fixed code (Meta's "Error codes" page, read 27 December 2026). */
export function messengerRefusal(error: unknown): MessengerErrorCode {
  if (!(error instanceof MetaApiError)) return 'meta_error';
  if (error instanceof HumanAgentRefusedError) return 'messenger_window_closed';
  const { code, subcode } = error;
  if (isMetaTokenInvalid(error)) return 'messenger_token_invalid';
  if (isMetaThrottle(error)) return 'rate_limited';
  // 200:2018028: Meta has not approved the app yet, so it may write to its testers only: this person, not the Page.
  if (isMetaDmRefusal(error) || (code === 100 && subcode === 2018001) || (code === 200 && subcode === 2018028)) return 'recipient_unavailable';
  if (code === 10 && subcode && WINDOW_CLOSED.has(subcode)) return 'messenger_window_closed';
  if (code === 100 && subcode && MEDIA_REFUSED.has(subcode)) return 'media_refused';
  // Other subcodes of 10 and 200 are about one chat or one feature, so they say nothing about the whole Page.
  if (isPermissionRefusal(error) && (!subcode || (code === 10 && subcode === 1404170))) return 'messenger_permission_missing';
  return 'meta_error';
}

/** The mid Meta knows a stored message by, for a quote: none for a tap that came without one, or for a message Meta never accepted. */
export function quotableMid(messageId: string | null): string | undefined {
  // `<mid>#1`: a further file of the same message (parse.ts).
  const mid = messageId?.replace(/#\d+$/, '') ?? '';
  return /^[\x21-\x7e]{1,512}$/.test(mid) && !mid.startsWith('msgrpb:') ? mid : undefined;
}
