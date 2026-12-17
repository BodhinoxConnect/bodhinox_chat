/**
 * "Block on WhatsApp" (spam-a), behind WHATSAPP_BLOCK_USERS_ENABLED: Meta's block users API for one customer on one
 * of the workspace's numbers. Separate from the in-app block (contacts.blocked_at).
 *
 * An admin's request writes the whatsapp_user_blocks row, one job and the audit row in one transaction. The job
 * commits state 'calling' for its own attempt before the one call to Meta, so a repeated or old job calls nothing.
 * An unclear answer stays 'unknown' and is never tried again by itself: an admin checks WhatsApp Manager and asks again.
 * Payloads hold ids only; nothing here logs a number.
 */
import { isSuspended } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { whatsappBlockEnabled } from '@/lib/inbox/spam/config';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { decrypt } from './encryption';
import { setWhatsAppUserBlock, type UserBlockResult } from './meta-api';
import { getNumberConfig, isNumberDisconnected, NoNumberError } from './numbers';

export const WHATSAPP_BLOCK_JOB = 'whatsapp.block_user';
export type BlockAction = 'block' | 'unblock';
export type BlockView = 'none' | 'blocking' | 'blocked' | 'unblocking' | 'unblocked' | 'failed' | 'unknown';
export type BlockRefusal = 'window_closed' | 'in_progress' | 'no_phone' | 'no_number';
/** A request still open after this long has no known result (a stopped worker, say). */
const STALE_MINUTES = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Target { contact_id: string | null; whatsapp_config_id: string | null; phone: string | null; recent: boolean }

/** The visible WhatsApp chat, or null. Meta blocks only someone who wrote to this number in the last 24 hours. */
async function readTarget(tx: TenantTransaction, accountId: string, conversationId: string): Promise<Target | null> {
  const [row] = await tx.$queryRaw<Target[]>`SELECT c.contact_id::text AS contact_id,c.whatsapp_config_id::text AS whatsapp_config_id,ct.phone,
      EXISTS(SELECT 1 FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer'
        AND m.created_at > now() - interval '24 hours') AS recent
    FROM conversations c LEFT JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='whatsapp' AND ${conversationVisible('c')}`;
  return row ?? null;
}

const metaUser = (phone: string | null): string | null => {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? `+${digits}` : null;
};

/** Call it in the admin's own tenant transaction; everything commits together. Null when the chat is not found. */
export async function requestWhatsAppBlock(
  tx: TenantTransaction, ctx: TenantContext, conversationId: string, action: BlockAction,
): Promise<{ state: 'blocking' | 'unblocking' } | { refused: BlockRefusal } | null> {
  const target = await readTarget(tx, ctx.accountId, conversationId);
  if (!target) return null;
  if (!target.whatsapp_config_id) return { refused: 'no_number' };
  if (!target.contact_id || !metaUser(target.phone)) return { refused: 'no_phone' };
  if (action === 'block' && !target.recent) return { refused: 'window_closed' };
  const [row] = await tx.$queryRaw<{ id: string; attempt: number }[]>`INSERT INTO whatsapp_user_blocks AS b
      (account_id,contact_id,whatsapp_config_id,action,state,requested_by)
    VALUES(${ctx.accountId}::uuid,${target.contact_id}::uuid,${target.whatsapp_config_id}::uuid,${action},'queued',${ctx.userId ?? null}::uuid)
    ON CONFLICT(account_id,contact_id,whatsapp_config_id) DO UPDATE SET action=EXCLUDED.action,state='queued',attempt=b.attempt+1,
      error_code=NULL,requested_by=EXCLUDED.requested_by,requested_at=now(),called_at=NULL,finished_at=NULL,updated_at=now()
    WHERE b.state NOT IN ('queued','calling') OR b.requested_at < now() - make_interval(mins => ${STALE_MINUTES}::integer)
    RETURNING id::text AS id,attempt`;
  if (!row) return { refused: 'in_progress' };
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
    VALUES(${WHATSAPP_BLOCK_JOB},${ctx.accountId}::uuid,${JSON.stringify({ blockId: row.id, attempt: row.attempt })}::jsonb,
      ${`wa-block:${row.id}:${row.attempt}`},1) ON CONFLICT(dedupe_key) DO NOTHING`;
  const metadata = JSON.stringify({ conversation_id: conversationId, whatsapp_config_id: target.whatsapp_config_id });
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${ctx.accountId}::uuid,${ctx.userId ?? null}::uuid,${`whatsapp.${action}_requested`},${target.contact_id},${metadata}::jsonb)`;
  return { state: action === 'block' ? 'blocking' : 'unblocking' };
}

export interface BlockStatus { state: BlockView; error_code: string | null }

/** Where the customer stands on this chat's number, or null when the chat is not found. */
export async function readWhatsAppBlock(tx: TenantTransaction, accountId: string, conversationId: string): Promise<BlockStatus | null> {
  const [row] = await tx.$queryRaw<{ action: BlockAction | null; state: string | null; error_code: string | null; stale: boolean | null }[]>`
    SELECT b.action,b.state,b.error_code,b.requested_at < now() - make_interval(mins => ${STALE_MINUTES}::integer) AS stale
    FROM conversations c LEFT JOIN whatsapp_user_blocks b
      ON b.account_id=c.account_id AND b.contact_id=c.contact_id AND b.whatsapp_config_id=c.whatsapp_config_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='whatsapp' AND ${conversationVisible('c')}`;
  if (!row) return null;
  const blocking = row.action === 'block';
  if (!row.state) return { state: 'none', error_code: null };
  if (row.state === 'done') return { state: blocking ? 'blocked' : 'unblocked', error_code: null };
  if (row.state === 'failed') return { state: 'failed', error_code: row.error_code };
  if (row.state === 'unknown' || row.stale) return { state: 'unknown', error_code: null };
  return { state: blocking ? 'blocking' : 'unblocking', error_code: null };
}

export interface BlockOutcome { state: 'done' | 'failed' | 'unknown'; code: string | null }

/** What Meta's answer means; null stands for a call that gave none (network error, timeout, not JSON). */
export function classifyBlockResult(result: UserBlockResult | null): BlockOutcome {
  if (!result) return { state: 'unknown', code: null };
  if (result.applied) return { state: 'done', code: null };
  if (result.httpStatus >= 500) return { state: 'unknown', code: null };
  const codes = [result.userErrorCode, result.errorCode];
  // 139103 (internal error) and 139102 (the list changed meanwhile) do not say whether it took effect.
  if (codes.includes(139103) || codes.includes(139102)) return { state: 'unknown', code: null };
  const failed = (code: string): BlockOutcome => ({ state: 'failed', code });
  if (codes.includes(131047)) return failed('window_closed');
  if (codes.includes(131021)) return failed('self');
  if (codes.includes(139101)) return failed('limit_reached');
  if (codes.includes(130429) || result.httpStatus === 429) return failed('rate_limited');
  if (codes.some((code) => code !== null && [10, 100, 190, 200].includes(code))) return failed('not_allowed');
  if (result.httpStatus >= 400 || result.userErrorCode !== null) return failed('meta_error');
  return { state: 'unknown', code: null };
}

/** Job whatsapp.block_user. It runs once (max_attempts 1) and never throws after the call. */
export async function handleWhatsAppBlockJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const { blockId, attempt } = payload;
  if (typeof blockId !== 'string' || !UUID.test(blockId) || !Number.isInteger(attempt)) throw new Error('Invalid job identifier');
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const settle = (tx: TenantTransaction, from: 'queued' | 'calling', { state, code }: BlockOutcome) =>
    tx.$executeRaw`UPDATE whatsapp_user_blocks SET state=${state},error_code=${code},finished_at=now(),updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${blockId}::uuid AND attempt=${attempt as number} AND state=${from}`;

  const call = await worker(async (tx) => {
    const [row] = await tx.$queryRaw<{ action: BlockAction; phone: string | null; whatsapp_config_id: string }[]>`
      SELECT b.action,ct.phone,b.whatsapp_config_id::text AS whatsapp_config_id FROM whatsapp_user_blocks b
      JOIN contacts ct ON ct.account_id=b.account_id AND ct.id=b.contact_id
      WHERE b.account_id=${accountId}::uuid AND b.id=${blockId}::uuid AND b.attempt=${attempt as number} AND b.state='queued' FOR UPDATE OF b`;
    if (!row) return null;
    const refuse = async (code: string) => { await settle(tx, 'queued', { state: 'failed', code }); return null; };
    if (!whatsappBlockEnabled()) return refuse('disabled');
    if (await isSuspended(tx, accountId)) return refuse('suspended');
    const user = metaUser(row.phone);
    if (!user) return refuse('no_phone');
    const number = await getNumberConfig(tx, accountId, row.whatsapp_config_id).catch((error: unknown) => {
      if (error instanceof NoNumberError) return null;
      throw error;
    });
    if (!number || isNumberDisconnected(number) || !number.phone_number_id || !number.access_token) return refuse('not_connected');
    let accessToken: string;
    try { accessToken = decrypt(number.access_token); } catch { return refuse('not_connected'); }
    try { assertStagingRecipient('whatsapp', user); } catch { return refuse('not_allowed'); }
    await tx.$executeRaw`UPDATE whatsapp_user_blocks SET state='calling',called_at=now(),updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${blockId}::uuid`;
    return { phoneNumberId: number.phone_number_id, accessToken, user, block: row.action === 'block' };
  });
  if (!call) return;

  const outcome = classifyBlockResult(await setWhatsAppUserBlock(call).catch(() => null));
  // If this write fails the row stays 'calling' and reads as unknown after ten minutes.
  await worker((tx) => settle(tx, 'calling', outcome)).catch(() =>
    console.error('[whatsapp-block] result not saved', { accountId, blockId }));
}
