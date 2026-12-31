/**
 * Unsent DMs, behind INSTAGRAM_MESSAGE_UNSEND_ENABLED. The webhook checks the switch.
 *
 * Meta reports one as a message event with the original mid and is_deleted. It clears and marks the stored rows of that
 * message (one per attachment), and only on an exact match: the same workspace, Instagram account, sender and mid.
 * Attachments are Meta links we never copy, so there is no stored file to delete. The rest of the app already treats a
 * row with deleted_by_customer_at as deleted (v1.1-r: bubble, list preview, AI context, export, API).
 * No message, unread count, notification, rule, AI run or webhook comes from an unsend. Nothing here logs ids or content.
 *
 * A notice can be handled before its message is stored (that delivery is waiting to retry), so one that matches
 * nothing is tried again by the instagram.message_unsend_retry job.
 */
import { FIRST_MESSAGE_CHARS } from '@/lib/contacts/first-message';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { DELETED_PREVIEW } from '@/lib/inbox/deleted-message';
import { enqueueJob } from '@/lib/jobs/queue';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { instagramMessageUnsendEnabled } from './config';
import { INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB } from './jobs';

export type UnsendOutcome = 'cleared' | 'already' | 'not_found';
/** Just after the original delivery's own retries, which use the same backoff and attempt count. */
const RETRY_DELAY_MS = 15_000;
/** An older notice that matches nothing is dropped at once: its message is not on its way. */
const RETRY_FRESH_MS = 24 * 60 * 60 * 1000;
/** process-webhook.ts stores at most 10 attachments of a message: `<mid>`, then `<mid>#1` to `<mid>#9`. */
const MAX_ATTACHMENTS = 10;

export interface UnsendInput {
  accountId: string;
  instagramAccountId: string;
  igsid: string;
  mid: string;
  at: Date;
}

/** The customer unsent a message. The retry is queued before the webhook's job finishes; a redelivery reuses it. */
export async function applyCustomerUnsend(input: UnsendInput): Promise<UnsendOutcome> {
  const outcome = await clearMessage(input);
  if (outcome !== 'not_found' || Date.now() - input.at.getTime() > RETRY_FRESH_MS) return outcome;
  const { accountId, instagramAccountId, igsid, mid, at } = input;
  await enqueueJob(INSTAGRAM_MESSAGE_UNSEND_RETRY_JOB, { instagramAccountId, igsid, mid, at: at.toISOString() }, {
    tenantId: accountId, runAt: new Date(Date.now() + RETRY_DELAY_MS), maxAttempts: LONG_RETRY_ATTEMPTS,
    dedupeKey: `igunsend:${accountId}:${instagramAccountId}:${mid}`,
  });
  return outcome;
}

/** Throws while the message is still missing, so the queue retries; the last attempt ends quietly. */
export async function handleUnsendRetryJob(accountId: string, payload: Record<string, unknown>, lastAttempt: boolean): Promise<void> {
  if (!instagramMessageUnsendEnabled()) return;
  const { instagramAccountId, igsid, mid, at } = payload;
  if (typeof instagramAccountId !== 'string' || typeof igsid !== 'string' || typeof mid !== 'string' || typeof at !== 'string')
    throw new Error('Invalid unsend retry payload');
  if (await clearMessage({ accountId, instagramAccountId, igsid, mid, at: new Date(at) }) !== 'not_found') return;
  if (!lastAttempt) throw new Error('The unsent message is not stored yet');
}

function clearMessage({ accountId, instagramAccountId, igsid, mid, at }: UnsendInput): Promise<UnsendOutcome> {
  const stored = Array.from({ length: MAX_ATTACHMENTS }, (_, index) => (index === 0 ? mid : `${mid}#${index}`));
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The conversation is locked too, so a message arriving now cannot have its list preview overwritten below.
    const rows = await tx.$queryRaw<{ id: string; conversation_id: string; contact_id: string; content_text: string | null; deleted: boolean }[]>`
      SELECT m.id::text AS id, m.conversation_id::text AS conversation_id, c.contact_id::text AS contact_id, m.content_text, m.deleted_by_customer_at IS NOT NULL AS deleted
      FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      JOIN contact_channel_identities i ON i.account_id=c.account_id AND i.contact_id=c.contact_id
        AND i.instagram_account_id=c.instagram_account_id
      WHERE m.account_id=${accountId}::uuid AND m.message_id=ANY(${stored}::text[]) AND m.sender_type='customer'
        AND c.channel='instagram' AND c.instagram_account_id=${instagramAccountId}::uuid AND i.external_id=${igsid}
      ORDER BY m.id
      FOR NO KEY UPDATE OF c, m`;
    if (!rows.length) return 'not_found';
    const ids = rows.filter((row) => !row.deleted).map((row) => row.id);
    if (!ids.length) return 'already';

    await tx.$executeRaw`UPDATE messages SET deleted_by_customer_at=LEAST(${at}::timestamptz, now()),
        content_text=NULL, media_url=NULL, media_type=NULL, interactive_payload=NULL
      WHERE account_id=${accountId}::uuid AND id=ANY(${ids}::uuid[])`;
    // The copy kept for the segment rule "first message contains" (S7c) goes with it.
    const texts = rows.flatMap((row) => (!row.deleted && row.content_text ? [row.content_text] : []));
    if (texts.length) await tx.$executeRaw`UPDATE contacts SET first_message_text=NULL
      WHERE account_id=${accountId}::uuid AND id=${rows[0].contact_id}::uuid
        AND first_message_text IN (SELECT left(t, ${FIRST_MESSAGE_CHARS}::int) FROM unnest(${texts}::text[]) t)`;
    // What was said in a voice note goes with it; a transcript still being made finds no row and is dropped.
    await tx.$executeRaw`DELETE FROM message_transcripts WHERE account_id=${accountId}::uuid AND message_id=ANY(${ids}::uuid[])`;
    // Its translation too (v3.4-c), also one still being made.
    await tx.$executeRaw`DELETE FROM message_translations WHERE account_id=${accountId}::uuid AND message_id=ANY(${ids}::uuid[])`;
    // A CRM value read from it (v3.4-e): a trigger dismisses one that waits and clears what the customer said.
    await tx.$executeRaw`UPDATE ai_crm_proposals SET message_id=NULL WHERE account_id=${accountId}::uuid AND message_id=ANY(${ids}::uuid[])`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${DELETED_PREVIEW}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${rows[0].conversation_id}::uuid AND (
        SELECT n.id FROM messages n WHERE n.account_id=${accountId}::uuid AND n.conversation_id=${rows[0].conversation_id}::uuid
        ORDER BY n.created_at DESC, n.arrival_sequence DESC LIMIT 1) = ANY(${ids}::uuid[])`;
    return 'cleared';
  }, getWorkerPrisma());
}
