/**
 * What an Instagram campaign may already have sent (backlog 69), read from the send records and the flow runs, never from the person's
 * status alone: a worker can die between the two. Used when a campaign ends and by the audiences "failed" and "did not receive".
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';

/** Notes on a person who counts as sent, because their flow began. */
export const IG_FLOW_NOTE = {
  stopped: 'The flow started but stopped with an error; see the runs of the flow',
  interrupted: 'The flow started, but the sending was interrupted; see the runs of the flow',
} as const;

/** The start key of the flow run a campaign began for one person (flow_runs.start_key). */
export const flowStartKey = (recipientId: string) => `campaign:${recipientId}`;

/** SQL: how the flow run begun for recipient `r` stands, or NULL. The chat may belong to another contact since (a merge). */
export const CAMPAIGN_FLOW_RUN = Prisma.sql`(SELECT f.status FROM flow_runs f WHERE f.account_id=r.account_id
  AND f.contact_id IN (r.contact_id, (SELECT v.contact_id FROM conversations v WHERE v.account_id=r.account_id AND v.id=r.conversation_id))
  AND f.start_key=${flowStartKey('')} || r.id::text LIMIT 1)`;

const keyPrefix = (accountId: string, broadcastId: string) => `${accountId}:broadcast:${broadcastId}:`.toLowerCase();

/** SQL: the send records of the campaign that Meta accepted or may have (not one it refused), with the recipient's id. Keys: broadcastIntentKey. */
function sendRecords(accountId: string, broadcastId: string): Prisma.Sql {
  return Prisma.sql`SELECT split_part(o.idempotency_key, ':', 4) AS recipient, o.status, o.result
    FROM outbound_intents o WHERE o.account_id=${accountId}::uuid AND o.idempotency_key LIKE ${`${keyPrefix(accountId, broadcastId)}%`} AND o.status<>'failed'`;
}

const isInstagram = (accountId: string, broadcastId: string) =>
  Prisma.sql`(SELECT b.channel FROM broadcasts b WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid)='instagram'`;

/**
 * SQL over `contacts c`: not counted as sent, but the message of this Instagram campaign may have reached them (unclear, or the worker
 * stopped before it was noted). FALSE for everybody in a campaign of another channel. `contactId`: the query is about this contact only.
 */
export const maybeSentOnInstagram = (accountId: string, broadcastId: string, contactId?: string): Prisma.Sql =>
  Prisma.sql`c.id IN (SELECT r.contact_id FROM broadcast_recipients r
    WHERE ${isInstagram(accountId, broadcastId)} AND r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.contact_id IS NOT NULL
      ${contactId ? Prisma.sql`AND r.contact_id=${contactId}::uuid` : Prisma.empty} AND r.status IN ('pending','failed','cancelled')
      AND (r.outcome_uncertain_at IS NOT NULL OR r.id::text IN (SELECT s.recipient FROM (${sendRecords(accountId, broadcastId)}) s) OR ${CAMPAIGN_FLOW_RUN} IS NOT NULL))`;

/**
 * When an Instagram campaign ends: whoever a stopped worker left without a result gets the one their send record or flow run shows. A begun
 * flow or an accepted message is sent; an open send is unclear, for staff. Does nothing for another channel. Returns how many became unclear.
 * A person whose result is being saved right now is passed over (that save wins; waiting for it while holding the campaign would deadlock).
 */
export async function settleInstagramSends(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string; status: string; began: boolean }[]>`
    WITH s AS (
      SELECT recipient, bool_or(status='accepted') AS accepted, bool_or(status<>'accepted') AS open,
        max(result->>'messageId') AS mid, bool_or(result->>'flow'='stopped') AS stopped
      FROM (${sendRecords(accountId, broadcastId)}) i GROUP BY recipient
    ), due AS (
      SELECT r.id, x.run, s.accepted, s.open, s.mid, s.stopped
      FROM broadcast_recipients r LEFT JOIN s ON s.recipient=r.id::text CROSS JOIN LATERAL (SELECT ${CAMPAIGN_FLOW_RUN} AS run) x
      WHERE ${isInstagram(accountId, broadcastId)} AND r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid
        AND r.status IN ('pending','failed') AND r.outcome_uncertain_at IS NULL AND (s.recipient IS NOT NULL OR x.run IS NOT NULL)
      FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE broadcast_recipients r SET error_code=NULL,
      status=CASE WHEN due.run IS NOT NULL OR due.accepted THEN 'sent' ELSE 'failed' END,
      sent_at=CASE WHEN due.run IS NOT NULL OR due.accepted THEN COALESCE(r.sent_at, now()) ELSE r.sent_at END,
      whatsapp_message_id=COALESCE(due.mid, r.whatsapp_message_id),
      outcome_uncertain_at=CASE WHEN due.run IS NOT NULL OR due.accepted THEN NULL ELSE now() END,
      error_message=CASE WHEN due.run='failed' OR (due.run IS NULL AND due.accepted AND due.stopped) THEN ${IG_FLOW_NOTE.stopped}::text
        WHEN due.run='active' AND due.open THEN ${IG_FLOW_NOTE.interrupted}::text
        WHEN due.run IS NOT NULL OR due.accepted THEN NULL ELSE ${UNCERTAIN_SEND_MESSAGE}::text END
    FROM due WHERE r.account_id=${accountId}::uuid AND r.id=due.id
    RETURNING r.id::text AS id, r.status, due.run IS NOT NULL AS began`;
  // The campaign's own question about a begun flow is answered; an unclear message of the flow has its own line in Needs review.
  const began = rows.filter((row) => row.began).map((row) => row.id);
  if (began.length) await tx.$executeRaw`UPDATE outbound_intents SET status='accepted', result=COALESCE(result, '{}'::jsonb), updated_at=now()
    WHERE account_id=${accountId}::uuid AND status IN ('dispatching','unknown') AND idempotency_key LIKE ${`${keyPrefix(accountId, broadcastId)}%`}
      AND split_part(idempotency_key, ':', 4) = ANY(${began}::text[])`;
  return rows.filter((row) => row.status === 'failed').length;
}
