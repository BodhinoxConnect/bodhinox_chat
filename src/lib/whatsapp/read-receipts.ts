/**
 * Read receipts (blue ticks) for WhatsApp customers (v1.3-q), behind READ_RECEIPTS_ENABLED (exactly "true", web
 * and worker) and the workspace setting workspace_inbox_settings.send_read_receipts (off by default).
 *
 * Opening an unread WhatsApp chat (RPC mark_conversation_read) or marking chats as read, one or in bulk, queues
 * one whatsapp.mark_read job per chat for its latest customer message, in the same transaction that clears the
 * unread count. A bulk action's receipts are spread one a second (RECEIPT_SPACING_SECONDS), so the workspace's own campaign,
 * which shares the bulk lane, keeps its turns; one chat's receipt is due at once. The worker reads everything again, then asks Meta to mark that message (and the earlier ones) as read.
 * Asking twice is harmless, so a 429, a 5xx or a timeout is tried again; any other 4xx is dropped.
 * Payloads hold internal ids only; logs hold Meta's codes only.
 */
import { Prisma } from '@prisma/client';

import { isSuspended } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { decrypt } from './encryption';
import { markMessageRead, MetaApiError } from './meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from './numbers';

export const MARK_READ_JOB = 'whatsapp.mark_read';
const MARK_READ_MAX_ATTEMPTS = 3;
/** Between two receipts of a bulk action: the largest one (5,000 chats) takes about 85 minutes. */
const RECEIPT_SPACING_SECONDS = 1;
/** Older messages are left alone: Meta refuses to mark them. */
const MARK_READ_MAX_AGE_DAYS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readReceiptsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.READ_RECEIPTS_ENABLED === 'true';
}

/**
 * Queue the receipts for the unread WhatsApp chats among `conversationIds` that this member may see. Call it in
 * the transaction that clears the unread count, BEFORE it is cleared. Returns how many jobs were added: one per
 * latest customer message, however often the chat is opened. No query at all for a viewer or with the switch off.
 * A job that failed for good is not queued again for the same message: the app role may only add jobs, not change them.
 */
export async function queueReadReceipts(
  tx: TenantTransaction,
  ctx: Pick<TenantContext, 'accountId' | 'role'>,
  conversationIds: readonly string[],
): Promise<number> {
  const ids = conversationIds.filter((id) => UUID.test(id));
  if (!readReceiptsEnabled() || ctx.role === 'viewer' || !ids.length) return 0;
  // Newest message first, after the receipts already waiting (an earlier chunk or bulk action).
  const runAt = ids.length === 1 ? Prisma.sql`now()` : Prisma.sql`GREATEST(now(), (SELECT max(j.run_at) FROM jobs j
      WHERE j.tenant_id=${ctx.accountId}::uuid AND j.type=${MARK_READ_JOB} AND j.status='pending') + make_interval(secs => ${RECEIPT_SPACING_SECONDS}::integer))
      + make_interval(secs => ${RECEIPT_SPACING_SECONDS}::integer * (row_number() OVER (ORDER BY m.created_at DESC, m.id) - 1))`;
  return tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,run_at)
    SELECT ${MARK_READ_JOB}, c.account_id, jsonb_build_object('conversationId', c.id, 'messageId', m.id),
      'mark-read:' || c.account_id || ':' || m.id, ${MARK_READ_MAX_ATTEMPTS}::integer, ${runAt}
    FROM conversations c
    CROSS JOIN LATERAL (
      SELECT latest.id, latest.message_id, latest.coexistence_origin, latest.created_at FROM messages latest
      WHERE latest.account_id=c.account_id AND latest.conversation_id=c.id AND latest.sender_type='customer'
      ORDER BY latest.created_at DESC, latest.arrival_sequence DESC LIMIT 1) m
    WHERE c.account_id=${ctx.accountId}::uuid AND c.id = ANY(${ids}::uuid[])
      AND c.channel='whatsapp' AND COALESCE(c.unread_count,0) > 0 AND ${conversationVisible('c')}
      AND m.message_id IS NOT NULL AND m.coexistence_origin IS NULL
      AND m.created_at > now() - make_interval(days => ${MARK_READ_MAX_AGE_DAYS}::integer)
      AND EXISTS (SELECT 1 FROM workspace_inbox_settings s WHERE s.account_id=c.account_id AND s.send_read_receipts)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** Job whatsapp.mark_read. Returning without a call finishes the job; a thrown error is retried (3 attempts in all). */
export async function handleMarkReadJob(
  accountId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!readReceiptsEnabled()) return;
  const { conversationId, messageId } = payload;
  if (typeof conversationId !== 'string' || !UUID.test(conversationId) || typeof messageId !== 'string' || !UUID.test(messageId))
    throw new Error('Invalid job identifier');

  const target = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<{ message_id: string; whatsapp_config_id: string | null }[]>`SELECT m.message_id, c.whatsapp_config_id FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      JOIN workspace_inbox_settings s ON s.account_id=m.account_id AND s.send_read_receipts
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.conversation_id=${conversationId}::uuid
        AND c.channel='whatsapp' AND m.sender_type='customer' AND m.message_id IS NOT NULL AND m.coexistence_origin IS NULL
        AND m.created_at > now() - make_interval(days => ${MARK_READ_MAX_AGE_DAYS}::integer)`;
    if (!rows[0] || (await isSuspended(tx, accountId))) return null;
    try {
      const number = await getNumberConfig(tx, accountId, rows[0].whatsapp_config_id);
      return isNumberDisconnected(number) || !number.phone_number_id || !number.access_token ? null : { wamid: rows[0].message_id, number };
    } catch (error) {
      if (error instanceof NoNumberError) return null; // Nothing to mark with. A failed read is thrown, so the job is tried again.
      throw error;
    }
  }, getWorkerPrisma());
  if (!target) return;

  const accessToken = decrypt(target.number.access_token);
  try {
    await markMessageRead({ phoneNumberId: target.number.phone_number_id, accessToken, messageId: target.wamid });
  } catch (error) {
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 429) {
      console.warn('[read receipt] dropped', { code: error.code, status: error.httpStatus });
      return;
    }
    throw new Error('read receipt retry');
  }
}
