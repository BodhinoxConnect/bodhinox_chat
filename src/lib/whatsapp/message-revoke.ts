/**
 * Delete notices ("revoke", v1.1-r), behind WHATSAPP_MESSAGE_DELETE_ENABLED. The callers check the switch.
 *
 * Meta sends them for numbers that are also on the WhatsApp Business app: a customer's as a `messages` entry of type
 * "revoke", the business's own as an smb_message_echoes entry of the same type. Each clears one message and marks it,
 * and only on an exact match: the same workspace, number, WhatsApp message id, side of the chat and person.
 * Anything else changes nothing. No message, unread count, notification, rule, AI run or webhook comes from a delete.
 * Nothing here logs ids or content.
 *
 * A workspace may keep what its customers delete (left-c, workspace_inbox_settings.keep_customer_deleted_messages, off
 * by default): the message is then only marked. The AI, the CRM log and transcription skip marked messages either way.
 * The business's own phone-app deletes always erase.
 *
 * A notice can be handled before its message is stored (that delivery failed and is waiting to retry), so one that
 * matches nothing is tried again by the whatsapp.message_revoke_retry job. One that never matches is only counted
 * (platform Health console, event REVOKE_NOT_MATCHED): if Meta's fields differ from its reference, that count grows.
 */
import { Prisma } from '@prisma/client';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { FIRST_MESSAGE_CHARS } from '@/lib/contacts/first-message';
import { DELETED_PREVIEW, messageDeleteEnabled } from '@/lib/inbox/deleted-message';
import { findMediaReferences } from '@/lib/inbox/media-library';
import { mediaObjectUrl } from '@/lib/storage/client';
import { enqueueJob } from '@/lib/jobs/queue';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { recordUnroutableWebhook } from '@/lib/repositories/routing';
import { removeMedia, storageConfigured } from '@/lib/storage/server';
import { phonesMatch } from './phone-utils';
import type { WaIdentity } from './wa-identity';

export type RevokeOutcome = 'tombstoned' | 'already' | 'not_found';
export const REVOKED_MEDIA_JOB = 'whatsapp.revoked_media_delete';
export const REVOKE_RETRY_JOB = 'whatsapp.message_revoke_retry';
/** Just after the original delivery's own retries, which use the same backoff and attempt count. */
const RETRY_DELAY_MS = 15_000;
/** An older notice that matches nothing is counted at once: its message is not on its way. */
const RETRY_FRESH_MS = 24 * 60 * 60 * 1000;
const MESSAGE_ID = /^[A-Za-z0-9._=:+/-]{1,256}$/;

type Person = Pick<WaIdentity, 'phone' | 'waUserId'>;
type Side = 'customer' | 'business';

export interface RevokeInput<Identity> {
  accountId: string;
  whatsappConfigId: string;
  originalMessageId: unknown;
  identity: Identity;
  /** When it was deleted, by Meta's clock; now when missing. */
  at: Date | null;
}

interface Target {
  id: string;
  conversation_id: string;
  contact_id: string;
  content_text: string | null;
  media_url: string | null;
  deleted: boolean;
  phone: string | null;
  wa_user_id: string | null;
}

/** The customer deleted a message they had sent. Its stored file is queued for deletion too. */
export function applyCustomerRevoke(input: RevokeInput<WaIdentity>): Promise<RevokeOutcome> {
  return applyRevoke(input, 'customer');
}

/** The business deleted its own message in the phone app. An echo may not name the recipient; when it does it must match. */
export function applyPhoneAppRevoke(input: RevokeInput<WaIdentity | null>): Promise<RevokeOutcome> {
  return applyRevoke(input, 'business');
}

const countUnmatched = (side: Side) =>
  recordUnroutableWebhook({ field: side === 'customer' ? 'messages' : 'smb_message_echoes', event: 'REVOKE_NOT_MATCHED', reason: 'unhandled' });

/** Queues the retry before the webhook's job finishes; a redelivered notice reuses the same retry. */
async function applyRevoke(input: RevokeInput<WaIdentity | null>, side: Side): Promise<RevokeOutcome> {
  const { accountId, whatsappConfigId, originalMessageId, identity, at } = input;
  const outcome = await tombstone(input, side);
  if (outcome !== 'not_found') return outcome;
  if (typeof originalMessageId !== 'string' || !MESSAGE_ID.test(originalMessageId) || (at && Date.now() - at.getTime() > RETRY_FRESH_MS)) {
    await countUnmatched(side);
    return outcome;
  }
  await enqueueJob(REVOKE_RETRY_JOB, {
    side, whatsappConfigId, originalMessageId, at: (at ?? new Date()).toISOString(),
    identity: identity && { phone: identity.phone, waUserId: identity.waUserId },
  }, {
    tenantId: accountId, runAt: new Date(Date.now() + RETRY_DELAY_MS), maxAttempts: LONG_RETRY_ATTEMPTS,
    dedupeKey: `revoke-retry:${accountId}:${whatsappConfigId}:${side}:${originalMessageId}`,
  });
  return outcome;
}

/**
 * Tries a notice again. Throws while its message is still missing, so the queue retries; the last attempt only counts
 * it. While the switch is off the notice is dropped, as any other one is.
 */
export async function handleRevokeRetryJob(accountId: string, payload: Record<string, unknown>, lastAttempt: boolean): Promise<void> {
  if (!messageDeleteEnabled()) return;
  const { side, whatsappConfigId, originalMessageId, identity, at } = payload as Record<string, unknown> & { identity: Person | null };
  if ((side !== 'customer' && side !== 'business') || typeof whatsappConfigId !== 'string' || typeof at !== 'string')
    throw new Error('Invalid delete notice retry payload');
  if (await tombstone({ accountId, whatsappConfigId, originalMessageId, identity, at: new Date(at) }, side) !== 'not_found') return;
  if (!lastAttempt) throw new Error('The deleted message is not stored yet');
  await countUnmatched(side);
}

/** Two blank phone numbers are not a match (a customer with a username may have none). */
function samePerson(target: Target, identity: Person): boolean {
  if (identity.waUserId && identity.waUserId === target.wa_user_id) return true;
  return !!identity.phone && !!target.phone && phonesMatch(target.phone, identity.phone);
}

async function tombstone(input: RevokeInput<Person | null>, side: Side): Promise<RevokeOutcome> {
  const { accountId, whatsappConfigId, originalMessageId, identity, at } = input;
  if (typeof originalMessageId !== 'string' || !MESSAGE_ID.test(originalMessageId)) return 'not_found';
  const customer = side === 'customer';
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The conversation is locked too, so a message arriving now cannot have its list preview overwritten below.
    const rows = await tx.$queryRaw<Target[]>`
      SELECT m.id::text AS id, m.conversation_id::text AS conversation_id, c.contact_id::text AS contact_id, m.content_text, m.media_url,
        (m.deleted_by_customer_at IS NOT NULL OR m.deleted_in_phone_app_at IS NOT NULL) AS deleted, ct.phone, ct.wa_user_id
      FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      WHERE m.account_id=${accountId}::uuid AND m.message_id=${originalMessageId}
        AND c.whatsapp_config_id=${whatsappConfigId}::uuid
        AND m.sender_type=ANY(${customer ? ['customer'] : ['agent', 'bot']}::text[])
      FOR NO KEY UPDATE OF m, c`;
    const target = rows[0];
    if (rows.length !== 1 || (identity ? !samePerson(target, identity) : customer)) return 'not_found';
    if (target.deleted) return 'already';

    if (customer) {
      const [settings] = await tx.$queryRaw<{ keep: boolean }[]>`SELECT keep_customer_deleted_messages AS keep
        FROM workspace_inbox_settings WHERE account_id=${accountId}::uuid`;
      if (settings?.keep) {
        await tx.$executeRaw`UPDATE messages SET deleted_by_customer_at=LEAST(COALESCE(${at}::timestamptz, now()), now())
          WHERE account_id=${accountId}::uuid AND id=${target.id}::uuid`;
        return 'tombstoned';
      }
    }

    await tx.$executeRaw`UPDATE messages SET
        deleted_by_customer_at=CASE WHEN ${customer} THEN LEAST(COALESCE(${at}::timestamptz, now()), now()) END,
        deleted_in_phone_app_at=CASE WHEN ${!customer} THEN LEAST(COALESCE(${at}::timestamptz, now()), now()) END,
        content_text=NULL, media_url=NULL, media_type=NULL, interactive_payload=NULL, referred_product_retailer_id=NULL
      WHERE account_id=${accountId}::uuid AND id=${target.id}::uuid`;
    // The copy kept for the segment rule "first message contains" (S7c) goes with it.
    if (customer && target.content_text) await tx.$executeRaw`UPDATE contacts SET first_message_text=NULL
      WHERE account_id=${accountId}::uuid AND id=${target.contact_id}::uuid AND first_message_text=left(${target.content_text}, ${FIRST_MESSAGE_CHARS}::int)`;
    // What was said in a voice note goes with it (v1.5-a); a transcript still being made finds no row and is dropped.
    await tx.$executeRaw`DELETE FROM message_transcripts WHERE account_id=${accountId}::uuid AND message_id=${target.id}::uuid`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${DELETED_PREVIEW}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${target.conversation_id}::uuid AND NOT EXISTS (
        SELECT 1 FROM messages d JOIN messages n ON n.account_id=d.account_id AND n.conversation_id=d.conversation_id
          AND (n.created_at, n.arrival_sequence) > (d.created_at, d.arrival_sequence)
        WHERE d.account_id=${accountId}::uuid AND d.id=${target.id}::uuid)`;

    // The business's own file stays; a customer's stored copy goes, queued in this transaction. Its media_objects row is
    // marked too: the message no longer names the file, so the mark is how the hourly sweep finds one the job missed.
    // A file a forwarded copy still uses (A01) stays; its row keeps this chat, so erasing the customer finds it (contact-erasure.ts).
    const key = customer ? storedChatMediaKey(target.media_url) : null;
    if (key) {
      await tx.$executeRaw`UPDATE media_objects o SET conversation_id=${target.conversation_id}::uuid,
          deleted_at=CASE WHEN ${unused('chat-media', key)} THEN now() END
        WHERE o.account_id=${accountId}::uuid AND o.bucket='chat-media' AND o.object_key=${key} AND o.deleted_at IS NULL`;
      await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
      VALUES(${REVOKED_MEDIA_JOB}, ${accountId}::uuid, ${JSON.stringify({ bucket: 'chat-media', key })}::jsonb,
        ${`revoked-media:${accountId}:${target.id}`}, 5) ON CONFLICT (dedupe_key) DO NOTHING`;
    }
    return 'tombstoned';
  }, getWorkerPrisma());
}

/** The object key behind a stored chat-media link; null for Meta's own media link, which stores nothing here. */
function storedChatMediaKey(mediaUrl: string | null): string | null {
  if (!mediaUrl?.startsWith('/api/media/object?')) return null;
  const params = new URLSearchParams(mediaUrl.slice(mediaUrl.indexOf('?') + 1));
  return params.get('bucket') === 'chat-media' ? params.get('key') || null : null;
}

/** SQL on media_objects `o`: not in the media library, and no message carries the file. */
function unused(bucket: string, key: string): Prisma.Sql {
  const url = mediaObjectUrl(bucket, key);
  return Prisma.sql`NOT o.in_library AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id=o.account_id
    AND m.media_url LIKE '/api/media/object?%' AND md5(m.media_url)=md5(${url}) AND m.media_url=${url})`;
}

/**
 * Whether a member put the file somewhere else: a template, flow, automation, quick reply, product, form, campaign,
 * website chat, AI agent (findMediaReferences), sequence, digital product or campaign waiting for its template.
 */
async function usedElsewhere(tx: TenantTransaction, accountId: string, bucket: string, key: string): Promise<boolean> {
  const [other] = await tx.$queryRaw<{ used: boolean }[]>`SELECT
    EXISTS (SELECT 1 FROM sequence_messages WHERE account_id=${accountId}::uuid AND strpos(wa_media_url, ${mediaObjectUrl(bucket, key)}) > 0)
    OR EXISTS (SELECT 1 FROM broadcasts WHERE account_id=${accountId}::uuid AND strpos(awaiting_header_media_url, ${mediaObjectUrl(bucket, key)}) > 0)
    OR EXISTS (SELECT 1 FROM shop_products p JOIN media_objects o ON o.account_id=p.account_id AND o.id=p.digital_media_id
      WHERE p.account_id=${accountId}::uuid AND o.bucket=${bucket} AND o.object_key=${key}) AS used`;
  return other.used || (await findMediaReferences(tx, accountId, bucket, key, new Date(), false)).length > 0;
}

/**
 * Deletes the stored copy of a file whose message the customer deleted, unless something still uses it. Safe to run
 * twice; a storage error lets the job retry. While the switch is off, or without storage, it erases nothing and
 * sweepRevokedMedia finishes the work later. Returns whether it deleted the file.
 */
export async function handleRevokedMediaJob(accountId: string, payload: Record<string, unknown>): Promise<boolean> {
  const { bucket, key } = payload;
  if (!messageDeleteEnabled() || bucket !== 'chat-media' || typeof key !== 'string' || !key || key.length > 1024 || !storageConfigured()) return false;
  const free = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM media_objects o
      WHERE o.account_id=${accountId}::uuid AND o.bucket=${bucket} AND o.object_key=${key} AND ${unused(bucket, key)}`;
    return found.length > 0 && !(await usedElsewhere(tx, accountId, bucket, key));
  }, getWorkerPrisma());
  if (free) await removeMedia({ accountId, role: 'owner' }, bucket, key, true);
  return free;
}

/**
 * One workspace's part of the hourly data.retention_sweep: files of deleted customer messages whose job did not remove
 * them (storage was down or not set up, or the switch was off for a while), and (A01) those a forwarded copy still used
 * then (conversation_id set, no deleted_at) and no message carries now. Returns files removed.
 */
export async function sweepRevokedMedia(accountId: string): Promise<number> {
  if (!messageDeleteEnabled() || !storageConfigured()) return 0;
  const inbound = Prisma.sql`o.account_id=${accountId}::uuid AND o.bucket='chat-media' AND NOT o.in_library
      AND starts_with(o.object_key, ${`account-${accountId}/inbound/`})`;
  // Two parts, not one OR: only so does PostgreSQL look all messages up in one pass (300,000 files: about a second, not minutes).
  // In no fixed order: files kept because something else uses them would else fill every page.
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ object_key: string }[]>`
    SELECT object_key FROM (
      SELECT o.object_key FROM media_objects o WHERE ${inbound} AND o.deleted_at < now() - interval '1 hour'
      UNION ALL
      SELECT o.object_key FROM media_objects o WHERE ${inbound} AND o.deleted_at IS NULL AND o.conversation_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id=o.account_id AND m.media_url LIKE '/api/media/object?%'
          AND m.media_url = ${mediaObjectUrl('chat-media', '')} || replace(o.object_key, '/', '%2F'))) f
    ORDER BY random() LIMIT 200`, getWorkerPrisma());
  let removed = 0;
  for (const row of rows) if (await handleRevokedMediaJob(accountId, { bucket: 'chat-media', key: row.object_key })) removed += 1;
  return removed;
}
