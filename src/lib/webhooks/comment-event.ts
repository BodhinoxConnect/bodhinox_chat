// v3.2-d: the instagram.comment_received webhook, behind WEBHOOK_SOURCE_ENABLED. Queued in the transaction that records the
// comment (instagram/process-webhook.ts), so a redelivered comment queues nothing twice and a crash loses nothing. The text
// is in these delivery jobs only when an endpoint asked for the event and Instagram. Apart from them it is only in Meta's raw
// webhook receipt (webhook_receipts), as before this event: the retention sweep deletes that, a contact erasure does not.
import { randomUUID } from 'node:crypto';
import { getEntitlements } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { buildWebhookEnvelope, WEBHOOK_DELIVERY_MAX_ATTEMPTS } from './deliver';
import { webhookSourceEnabled } from './events';

const EVENT = 'instagram.comment_received';

/** The fields of a parsed comment the event uses. The username is left out on purpose: it is never stored or queued. */
export interface WebhookComment {
  commentId: string; mediaId: string | null; parentCommentId: string | null; fromIgsid: string | null; live?: boolean; adId?: string; text: string;
}

export function commentWebhookData(owner: { instagramAccountId: string }, comment: WebhookComment) {
  return {
    comment_id: comment.commentId,
    post_id: comment.mediaId,
    parent_comment_id: comment.parentCommentId,
    instagram_account_id: owner.instagramAccountId,
    from_instagram_user_id: comment.fromIgsid,
    live: comment.live === true,
    ad_id: comment.adId ?? null,
    text: comment.text,
  };
}

/** Queues one delivery per active endpoint subscribed to the event and opted into Instagram; returns how many. */
export async function queueCommentWebhookTx(tx: TenantTransaction, owner: { accountId: string; instagramAccountId: string },
  comment: WebhookComment): Promise<number> {
  if (!webhookSourceEnabled()) return 0;
  const { accountId } = owner;
  const endpoints = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM webhook_endpoints
    WHERE account_id=${accountId}::uuid AND is_active AND events @> ARRAY[${EVENT}]::text[] AND channels @> ARRAY['instagram']::text[]`;
  // A plan without API access queues no deliveries, as in dispatchWebhookEvent.
  if (!endpoints.length || (await getEntitlements(tx, accountId)).features.api_access !== true) return 0;
  const id = randomUUID();
  const payload = JSON.stringify(buildWebhookEnvelope({
    id, event: EVENT, occurredAt: new Date().toISOString(), accountId, channel: 'instagram', data: commentWebhookData(owner, comment),
  }));
  for (const endpoint of endpoints)
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES('webhook.delivery',${accountId}::uuid,${JSON.stringify({ endpointId: endpoint.id, event: EVENT, payload })}::jsonb,
        ${`outbound-webhook:${id}:${endpoint.id}`},${WEBHOOK_DELIVERY_MAX_ATTEMPTS}) ON CONFLICT(dedupe_key) DO NOTHING`;
  return endpoints.length;
}
