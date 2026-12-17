// spam-a: the automatic rules for one new WhatsApp message, inside the transaction that stores it (ingest.ts, which
// also decides which messages are checked at all). Plain rules, no AI. Answers a reason code only: the text and the
// word that matched are never logged, stored or returned.
import { parseHoldCodeMessage } from '@/lib/appointments/types';
import { parseShopOrderMessage } from '@/lib/commerce/public-shop';
import { parseStockAlertMessage } from '@/lib/commerce/stock-alerts';
import type { TenantTransaction } from '@/lib/db/tenant';
import { hasBlockedWord, hasLink, normalizeMatchText } from '@/lib/moderation/text-match';
import { publicBaseUrl } from '@/lib/public-base-url';
import type { SpamRule } from './config';
import { readSpamSettings } from './settings';

/** The same text this often in an hour, from 20 characters on ("ok" and "hello?" repeat in normal chats). */
const REPEATS = 3;
const REPEAT_MIN_LENGTH = 20;

/** A link other than our own app's and WhatsApp's, which customers forward from our own buttons and pages. */
export function hasForeignLink(text: string): boolean {
  if (!hasLink(text)) return false;
  const own = ['wa.me', 'whatsapp.com', publicBaseUrl()?.hostname.toLowerCase()].filter((host): host is string => Boolean(host));
  // An own link is dropped; what follows its host is still looked at, so "wa.me/?text=https://other.example" counts.
  return hasLink(normalizeMatchText(text).split(' ').map((token) => {
    const [, host, rest] = /^[^\p{L}\p{N}]*(?:https?:\/\/)?([\p{L}\p{N}.-]+)(?::\d{1,5})?((?:[/?#].*)?)$/u.exec(token) ?? [];
    return host && own.some((name) => host === name || host.endsWith(`.${name}`)) ? rest : token;
  }).join(' '));
}

export async function detectSpamTx(
  tx: TenantTransaction,
  { accountId, contactId, conversationId, text }: { accountId: string; contactId: string; conversationId: string; text: string },
): Promise<SpamRule | null> {
  const settings = await readSpamSettings(tx, accountId);
  if (!settings.detect_links && !settings.detect_repeats && !settings.blocked_words.length) return null;
  // The codes our own shop, booking page and stock alerts put in the customer's message.
  if (parseHoldCodeMessage(text) || parseShopOrderMessage(text) || parseStockAlertMessage(text)) return null;

  let rule: SpamRule | null = null;
  if (hasBlockedWord(text, settings.blocked_words)) rule = 'blocked_word';
  else if (settings.detect_links && hasForeignLink(text)) rule = 'link';
  else if (settings.detect_repeats && normalizeMatchText(text).length >= REPEAT_MIN_LENGTH) {
    const [{ count }] = await tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM messages
      WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer'
        AND created_at > now() - interval '1 hour' AND lower(btrim(content_text))=lower(btrim(${text}))`;
    if (count >= REPEATS) rule = 'repeated';
  }
  if (!rule) return null;

  // Never a contact the business knows: imported or added by hand, ever answered by the team, or with an order, deal,
  // appointment or payment. Nor one a flow is talking to right now: the link may be the answer it asked for.
  const [contact] = await tx.$queryRaw<{ exempt: boolean }[]>`SELECT (ct.inbound_created_meta_id IS NULL)
      OR EXISTS(SELECT 1 FROM conversations v JOIN messages m ON m.account_id=v.account_id AND m.conversation_id=v.id
        WHERE v.account_id=ct.account_id AND v.contact_id=ct.id AND m.sender_type='agent')
      OR EXISTS(SELECT 1 FROM orders o WHERE o.account_id=ct.account_id AND o.contact_id=ct.id)
      OR EXISTS(SELECT 1 FROM deals d WHERE d.account_id=ct.account_id AND d.contact_id=ct.id)
      OR EXISTS(SELECT 1 FROM appointments a WHERE a.account_id=ct.account_id AND a.contact_id=ct.id)
      OR EXISTS(SELECT 1 FROM payment_links p WHERE p.account_id=ct.account_id AND p.contact_id=ct.id)
      OR EXISTS(SELECT 1 FROM whatsapp_pay_requests w WHERE w.account_id=ct.account_id AND w.contact_id=ct.id)
      OR EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=ct.account_id AND r.contact_id=ct.id AND r.status='active') AS exempt
    FROM contacts ct WHERE ct.account_id=${accountId}::uuid AND ct.id=${contactId}::uuid`;
  return contact && !contact.exempt ? rule : null;
}
