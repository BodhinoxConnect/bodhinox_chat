/**
 * v2.2-f website pop-ups: the inbound "... CODE <8 characters>" message (called from processInboundActions).
 *
 * The sender of the WhatsApp message is the lead, never the number somebody typed on the site. The first sender of an
 * unexpired code owns it; an unknown or expired code, someone else's, one of another workspace or sent to another number
 * than its link opened is ordinary text and counts against the sender's miss limit (the counter "ORDER <CODE>" uses). The claim marks the code
 * used, records the WhatsApp opt-in (history source 'popup') unless the contact opted out or in before, and the owner's
 * reply goes out once per contact and pop-up: one outbound intent inside the inbound job's stage checkpoint, in the open
 * window. Only the message that claimed a code may run its reply again (a replayed job); the same code in a later message,
 * like a second code of the same pop-up, gets no second reply and the usual bots answer. Logs carry outcome codes only.
 */
import { WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { rejectedByProvider } from '@/lib/commerce/cart-followup-jobs';
import { codeLimitReached, countMiss } from '@/lib/commerce/public-shop';
import { StoreError } from '@/lib/commerce/store-settings';
import { sendStorefrontText } from '@/lib/commerce/storefront';
import { withConsentSource } from '@/lib/contacts/consent-events';
import { automatedConsentRefusal } from '@/lib/contacts/send-suppression';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { POPUP_CODE } from './popups';

export interface PopupClaimInput {
  accountId: string;
  contactId: string;
  conversationId: string;
  /** messages.id of the message that carries the code: tells a replayed job from the customer sending the text again. */
  messageId: string;
  /** whatsapp_config.id the message arrived on (null for legacy single-number payloads). */
  whatsappConfigId: string | null;
  code: string;
}

export interface PopupClaimResult {
  /** True when the code was ours: flows, automations, AI and the away message then stay silent. */
  handled: boolean;
  outcome: 'claimed' | 'duplicate' | 'code_unknown' | 'rate_limited';
}

/** One reply per contact and pop-up, whatever happens to the job. */
export const popupReplyKey = (popupId: string, contactId: string) => `web_popup:${popupId}:${contactId}:reply`;

type Claim = { kind: 'miss' } | { kind: 'duplicate' } | { kind: 'claimed'; popupId: string; replyText: string };

interface CodeRow {
  id: string; popup_id: string; reply_text: string; deleted: boolean; whatsapp_config_id: string;
  contact_id: string | null; claim_message_id: string | null; claimed_at: Date | null; duplicate: boolean; expires_at: Date;
}

function claimCode(input: PopupClaimInput, now: Date): Promise<Claim> {
  const { accountId, contactId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx): Promise<Claim> => {
    // The row lock makes "first sender wins" exact: a second claimant waits, then sees the owner.
    const [hit] = await tx.$queryRaw<CodeRow[]>`
      SELECT c.id::text AS id, c.popup_id::text AS popup_id, c.contact_id::text AS contact_id, c.claim_message_id::text AS claim_message_id, c.claimed_at, c.duplicate, c.expires_at,
        p.reply_text, (p.deleted_at IS NOT NULL OR g.deleted_at IS NOT NULL) AS deleted, c.whatsapp_config_id::text AS whatsapp_config_id
      FROM web_popup_codes c JOIN web_popups p ON p.account_id=c.account_id AND p.id=c.popup_id
        JOIN web_widgets g ON g.account_id=p.account_id AND g.id=p.web_widget_id
      WHERE c.account_id=${accountId}::uuid AND c.code=${input.code} FOR UPDATE OF c`;
    if (!hit || hit.deleted || (input.whatsappConfigId && input.whatsappConfigId !== hit.whatsapp_config_id)) return { kind: 'miss' };
    const claimed: Claim = { kind: 'claimed', popupId: hit.popup_id, replyText: hit.reply_text };
    // Already used: the same message again is a replayed job (the reply's intent decides), another message of the same sender
    // is a duplicate whatever became of the first reply, and anyone else gets nothing.
    if (hit.claimed_at) {
      if (hit.contact_id !== contactId) return { kind: 'miss' };
      return !hit.duplicate && hit.claim_message_id === input.messageId ? claimed : { kind: 'duplicate' };
    }
    if (hit.expires_at.getTime() <= now.getTime()) return { kind: 'miss' };
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`web-popup:${accountId}:${contactId}:${hit.popup_id}`}, 0))`;
    const [earlier] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM web_popup_codes WHERE account_id=${accountId}::uuid AND popup_id=${hit.popup_id}::uuid
      AND contact_id=${contactId}::uuid AND claimed_at IS NOT NULL LIMIT 1`;
    await tx.$executeRaw`UPDATE web_popup_codes SET contact_id=${contactId}::uuid, conversation_id=${input.conversationId}::uuid,
        claim_message_id=${input.messageId}::uuid, claimed_at=now(), typed_phone=NULL, duplicate=${Boolean(earlier)}
      WHERE account_id=${accountId}::uuid AND id=${hit.id}::uuid AND claimed_at IS NULL`;
    if (earlier) return { kind: 'duplicate' };
    // An opt-out stays an opt-out, and an earlier opt-in keeps its own date and source.
    await withConsentSource(tx, 'popup', () => tx.$executeRaw`UPDATE contacts SET opted_in_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid AND opted_in_at IS NULL AND opted_out_at IS NULL`);
    return claimed;
  }, getWorkerPrisma());
}

/** The claim is replay-safe on its own; only the one reply runs in `runSend` (the inbound job passes its stage checkpoint). */
export async function handlePopupCode(
  input: PopupClaimInput,
  runSend: (send: () => Promise<unknown>) => Promise<unknown> = (send) => send(),
  now = new Date(),
): Promise<PopupClaimResult> {
  const { accountId, contactId, conversationId } = input;
  if (!POPUP_CODE.test(input.code)) return { handled: false, outcome: 'code_unknown' };
  if (await codeLimitReached(contactId)) return { handled: false, outcome: 'rate_limited' };
  const claim = await claimCode(input, now);
  if (claim.kind === 'miss') {
    await countMiss(contactId);
    return { handled: false, outcome: 'code_unknown' };
  }
  if (claim.kind === 'duplicate') return { handled: false, outcome: 'duplicate' };
  await runSend(async () => {
    try {
      if (await automatedConsentRefusal(accountId, { contactId }, 'automated')) {
        console.info('[web-popup] reply not sent', 'opted_out');
        return;
      }
      await sendStorefrontText({ accountId, contactId, conversationId, intentKey: popupReplyKey(claim.popupId, contactId), text: claim.replyText,
        sender: { kind: 'bot', service: true } });
    } catch (error) {
      // A refusal decided before the send or a provider rejection sent nothing and is not retried; an uncertain send propagates.
      const reason = error instanceof StoreError ? error.code : error instanceof WorkspaceSuspendedError ? 'workspace_suspended'
        : rejectedByProvider(error) ? 'provider_rejected' : null;
      if (!reason) throw error;
      console.warn('[web-popup] reply not sent', reason);
    }
  });
  return { handled: true, outcome: 'claimed' };
}
