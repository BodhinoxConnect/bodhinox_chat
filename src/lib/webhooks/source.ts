// v3.2-d: where a chat or message came from (ad, product, tracked link), for outbound webhooks and the public API. Server
// only, behind WEBHOOK_SOURCE_ENABLED. Every read filters the workspace, so another workspace's ad, product or link with
// the same id or code never shows. Nothing is logged.
import { parseChatLinkRef } from '@/lib/chat-links/ref';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import type { DispatchWebhookOptions } from './deliver';
import { webhookSourceEnabled } from './events';

/** All four keys are always present, in this order. */
export interface WebhookSource {
  /** Meta's ad id; null for a boosted post or an unknown referral type. */
  ad_id: string | null;
  /** The ad's name while its ad account is connected, else the headline the customer saw. */
  ad_name: string | null;
  /** The product's id in the business's own catalogue (Meta's product_retailer_id). */
  product_id: string | null;
  chat_link_id: string | null;
}

export const EMPTY_WEBHOOK_SOURCE: WebhookSource = Object.freeze({ ad_id: null, ad_name: null, product_id: null, chat_link_id: null });

const AD_NAME_MAX = 256;
const adName = (name: string | null | undefined) => (name ? Array.from(name).slice(0, AD_NAME_MAX).join('') : null);

/**
 * The source of one WhatsApp message (worker). conversation.created goes out before the tracked link is attributed, so
 * the "(ref CODE)" in `linkText` is looked up too and both webhooks of a message name the same link. A failed read
 * throws NotDispatchedError: nothing was queued yet, so the stage's claim is released and the job's retry runs it again.
 */
export async function messageWebhookSource(input: {
  accountId: string; conversationId: string; messageId: string; metaMessageId: string; linkText: string | null;
}): Promise<WebhookSource> {
  const { accountId, conversationId, messageId, metaMessageId } = input;
  const code = parseChatLinkRef(input.linkText);
  try {
    const [row] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<WebhookSource[]>`
      SELECT r.source_id AS ad_id, COALESCE(o.name, r.headline) AS ad_name,
        (SELECT m.referred_product_retailer_id FROM messages m
          WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.conversation_id=${conversationId}::uuid) AS product_id,
        COALESCE(
          (SELECT a.link_id FROM chat_link_attributions a WHERE a.account_id=${accountId}::uuid AND a.message_id=${messageId}::uuid),
          (SELECT l.id FROM chat_links l WHERE l.account_id=${accountId}::uuid AND l.code=${code}::text AND l.web_url IS NULL))::text AS chat_link_id
      FROM (SELECT 1) one
      LEFT JOIN ad_referrals r ON r.account_id=${accountId}::uuid AND r.wa_message_id=${metaMessageId} AND r.source_type='ad'
      LEFT JOIN meta_ad_objects o ON o.account_id=r.account_id AND o.level='ad' AND o.object_id=r.source_id`, getWorkerPrisma());
    return { ad_id: row.ad_id, ad_name: adName(row.ad_name), product_id: row.product_id, chat_link_id: row.chat_link_id };
  } catch {
    throw new NotDispatchedError('Webhook source lookup failed');
  }
}

/**
 * The last argument of dispatchWebhookEvent, spread into the call. Switch on: it also carries the source's lookup, which
 * runs only once an endpoint will receive the event. Switch off: the options as given, or no argument at all.
 * `load` null: a channel without sources.
 */
export function webhookSourceOptions(
  load: (() => Promise<WebhookSource>) | null, options?: DispatchWebhookOptions,
): [] | [DispatchWebhookOptions] {
  if (!webhookSourceEnabled()) return options ? [options] : [];
  return [{ ...options, source: load ?? (async () => EMPTY_WEBHOOK_SOURCE) }];
}

/**
 * How each conversation started, for the public API: its first ad, its first tracked link and the product of its first
 * customer message. The ids come from a query already limited to this workspace; one without a source is left out.
 */
export async function conversationSources(accountId: string, conversationIds: string[]): Promise<Map<string, WebhookSource>> {
  const sources = new Map<string, WebhookSource>();
  if (!conversationIds.length) return sources;
  const set = (id: string, part: Partial<WebhookSource>) => sources.set(id, { ...EMPTY_WEBHOOK_SOURCE, ...sources.get(id), ...part });
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const ads = await tx.$queryRaw<{ conversation_id: string; ad_id: string | null; ad_name: string | null }[]>`
      SELECT DISTINCT ON (r.conversation_id) r.conversation_id::text AS conversation_id, r.source_id AS ad_id,
        COALESCE(o.name, r.headline) AS ad_name
      FROM ad_referrals r
      LEFT JOIN meta_ad_objects o ON o.account_id=r.account_id AND o.level='ad' AND o.object_id=r.source_id
      WHERE r.account_id=${accountId}::uuid AND r.conversation_id = ANY(${conversationIds}::uuid[]) AND r.source_type='ad'
      ORDER BY r.conversation_id, r.created_at, r.id`;
    const links = await tx.$queryRaw<{ conversation_id: string; link_id: string }[]>`
      SELECT DISTINCT ON (conversation_id) conversation_id::text AS conversation_id, link_id::text AS link_id
      FROM chat_link_attributions
      WHERE account_id=${accountId}::uuid AND conversation_id = ANY(${conversationIds}::uuid[])
      ORDER BY conversation_id, created_at, id`;
    const products = await tx.$queryRaw<{ conversation_id: string; product_id: string }[]>`
      SELECT c.id::text AS conversation_id, m.product_id
      FROM unnest(${conversationIds}::uuid[]) AS c(id)
      CROSS JOIN LATERAL (
        SELECT referred_product_retailer_id AS product_id FROM messages
        WHERE account_id=${accountId}::uuid AND conversation_id=c.id AND sender_type='customer'
        ORDER BY created_at, arrival_sequence LIMIT 1) m
      WHERE m.product_id IS NOT NULL`;
    for (const row of ads) set(row.conversation_id, { ad_id: row.ad_id, ad_name: adName(row.ad_name) });
    for (const row of links) set(row.conversation_id, { chat_link_id: row.link_id });
    for (const row of products) set(row.conversation_id, { product_id: row.product_id });
  });
  return sources;
}
