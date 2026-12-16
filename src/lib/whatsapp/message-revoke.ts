/**
 * Delete notices ("revoke", v1.1-r), behind WHATSAPP_MESSAGE_DELETE_ENABLED. The callers check the switch.
 *
 * Meta sends them for numbers that are also on the WhatsApp Business app: a customer's as a `messages` entry of type
 * "revoke", the business's own as an smb_message_echoes entry of the same type. Each clears one message and marks it,
 * and only on an exact match: the same workspace, number, WhatsApp message id, side of the chat and person.
 * Anything else changes nothing. No message, unread count, notification, rule, AI run or webhook comes from a delete.
 * Nothing here logs ids or content.
 */
import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { DELETED_PREVIEW, messageDeleteEnabled } from '@/lib/inbox/deleted-message';
import { mediaObjectUrl } from '@/lib/storage/client';
import { removeMedia, storageConfigured } from '@/lib/storage/server';
import { phonesMatch } from './phone-utils';
import type { WaIdentity } from './wa-identity';

export type RevokeOutcome = 'tombstoned' | 'already' | 'not_found';
export const REVOKED_MEDIA_JOB = 'whatsapp.revoked_media_delete';
const MESSAGE_ID = /^[A-Za-z0-9._=:+/-]{1,256}$/;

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
  media_url: string | null;
  deleted: boolean;
  phone: string | null;
  wa_user_id: string | null;
}

/** The customer deleted a message they had sent. Its stored file is queued for deletion too. */
export function applyCustomerRevoke(input: RevokeInput<WaIdentity>): Promise<RevokeOutcome> {
  return tombstone(input, 'customer');
}

/** The business deleted its own message in the phone app. An echo may not name the recipient; when it does it must match. */
export function applyPhoneAppRevoke(input: RevokeInput<WaIdentity | null>): Promise<RevokeOutcome> {
  return tombstone(input, 'business');
}

/** Two blank phone numbers are not a match (a customer with a username may have none). */
function samePerson(target: Target, identity: WaIdentity): boolean {
  if (identity.waUserId && identity.waUserId === target.wa_user_id) return true;
  return !!identity.phone && !!target.phone && phonesMatch(target.phone, identity.phone);
}

async function tombstone(input: RevokeInput<WaIdentity | null>, side: 'customer' | 'business'): Promise<RevokeOutcome> {
  const { accountId, whatsappConfigId, originalMessageId, identity, at } = input;
  if (typeof originalMessageId !== 'string' || !MESSAGE_ID.test(originalMessageId)) return 'not_found';
  const customer = side === 'customer';
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    // The conversation is locked too, so a message arriving now cannot have its list preview overwritten below.
    const rows = await tx.$queryRaw<Target[]>`
      SELECT m.id::text AS id, m.conversation_id::text AS conversation_id, m.media_url,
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

    await tx.$executeRaw`UPDATE messages SET
        deleted_by_customer_at=CASE WHEN ${customer} THEN LEAST(COALESCE(${at}::timestamptz, now()), now()) END,
        deleted_in_phone_app_at=CASE WHEN ${!customer} THEN LEAST(COALESCE(${at}::timestamptz, now()), now()) END,
        content_text=NULL, media_url=NULL, media_type=NULL, interactive_payload=NULL
      WHERE account_id=${accountId}::uuid AND id=${target.id}::uuid`;
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${DELETED_PREVIEW}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${target.conversation_id}::uuid AND NOT EXISTS (
        SELECT 1 FROM messages d JOIN messages n ON n.account_id=d.account_id AND n.conversation_id=d.conversation_id
          AND (n.created_at, n.arrival_sequence) > (d.created_at, d.arrival_sequence)
        WHERE d.account_id=${accountId}::uuid AND d.id=${target.id}::uuid)`;

    // The business's own file stays; a customer's stored copy goes, queued in this transaction.
    const key = customer ? storedChatMediaKey(target.media_url) : null;
    if (key) await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
      VALUES(${REVOKED_MEDIA_JOB}, ${accountId}::uuid, ${JSON.stringify({ bucket: 'chat-media', key })}::jsonb,
        ${`revoked-media:${accountId}:${target.id}`}, 5) ON CONFLICT (dedupe_key) DO NOTHING`;
    return 'tombstoned';
  }, getWorkerPrisma());
}

/** The object key behind a stored chat-media link; null for Meta's own media link, which stores nothing here. */
function storedChatMediaKey(mediaUrl: string | null): string | null {
  if (!mediaUrl?.startsWith('/api/media/object?')) return null;
  const params = new URLSearchParams(mediaUrl.slice(mediaUrl.indexOf('?') + 1));
  return params.get('bucket') === 'chat-media' ? params.get('key') || null : null;
}

/**
 * Deletes the stored copy of a file whose message the customer deleted, unless something still uses it. Safe to run
 * twice; a storage error lets the job retry. While the switch is off it erases nothing.
 */
export async function handleRevokedMediaJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const { bucket, key } = payload;
  if (!messageDeleteEnabled() || bucket !== 'chat-media' || typeof key !== 'string' || !key || key.length > 1024 || !storageConfigured()) return;
  const url = mediaObjectUrl(bucket, key);
  const unused = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 FROM media_objects o
    WHERE o.account_id=${accountId}::uuid AND o.bucket=${bucket} AND o.object_key=${key} AND NOT o.in_library
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id=o.account_id AND m.media_url LIKE '/api/media/object?%'
        AND md5(m.media_url)=md5(${url}) AND m.media_url=${url})`, getWorkerPrisma());
  if (unused.length) await removeMedia({ accountId, role: 'owner' }, bucket, key, true);
}
