// v2.3-a: delivery reports. Exotel documents no signature of its own, so each SMS carries its own report address, signed by us: an HMAC of the
// connection and message id with a key derived from ENCRYPTION_KEY. The route checks it before it reads anything, keeps only ids and
// codes, and queues sms.report before it answers. A state only moves forward; a repeated or late report changes nothing, except for a failed
// or skipped row: "accepted" about another attempt corrects it when the row has no provider id, "delivered" always.
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { UUID_RE } from '@/lib/contacts/profile';
import { settleSmsRecipient } from '@/lib/broadcasts/sms-recipient';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { lockFallbackContact, settleFallbackStep } from '@/lib/fallback/settle';
import { SMS_REPORT_JOB } from './config';
import { smsAdapter, smsWorkerTx } from './connection';
import { recordSmsOptOut } from './consent';
import { SMS_PROVIDER_CODES, type SmsReport, type SmsStatus } from './types';

function reportKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'sms-report-address', 32));
}
export const signSmsReport = (connectionId: string, messageId: string): string =>
  createHmac('sha256', reportKey()).update(`${connectionId.toLowerCase()}:${messageId.toLowerCase()}`).digest('base64url');

export function smsReportSigned(connectionId: string, messageId: string | null, signature: string | null): boolean {
  if (!messageId || !signature || !UUID_RE.test(messageId)) return false;
  const expected = Buffer.from(signSmsReport(connectionId, messageId)), given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const smsReportUrl = (origin: string, connectionId: string, messageId: string): string =>
  `${origin}/api/integrations/sms/webhook/${connectionId}?m=${messageId}&s=${signSmsReport(connectionId, messageId)}`;

/** The fields of a report: a form (also multipart) or JSON, the two ways Exotel's own pages show it. Null when it is neither. */
export async function readReportFields(body: Buffer, contentType: string | null): Promise<Record<string, unknown> | null> {
  try {
    if (body.toString('utf8', 0, 20).trimStart().startsWith('{')) {
      const value: unknown = JSON.parse(body.toString('utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    }
    const type = contentType && /^multipart\/form-data/i.test(contentType) ? contentType : 'application/x-www-form-urlencoded';
    const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': type } }).formData();
    return Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === 'string'));
  } catch { return null; }
}

/** Queues one report, reduced to ids and codes. Only after its signature was checked. */
export async function queueSmsReport(connectionId: string, messageId: string, fields: Record<string, unknown> | null): Promise<'queued' | 'ignored'> {
  const worker = getWorkerPrisma();
  const [found] = await worker.$queryRaw<{ account_id: string | null }[]>`SELECT resolve_sms_connection(${connectionId}::uuid)::text AS account_id`;
  const report = found?.account_id && fields ? smsAdapter('exotel').readReport(fields) : null;
  if (!found?.account_id || !report) {
    console.warn('[sms] report ignored', { connectionId, messageId, reason: found?.account_id ? 'not_understood' : 'connection_removed' });
    return 'ignored';
  }
  await worker.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    VALUES(${SMS_REPORT_JOB}, ${found.account_id}::uuid, ${JSON.stringify({ connectionId, messageId, ...report })}::jsonb,
      ${`${SMS_REPORT_JOB}:${messageId}:${report.providerMessageId}:${report.state}:${report.providerCode ?? ''}`}, 5) ON CONFLICT (dedupe_key) DO NOTHING`;
  return 'queued';
}

/** The sms.report job. */
export async function handleSmsReportJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const { connectionId, messageId, providerMessageId, state, providerCode, reason } = payload as Partial<SmsReport> & { connectionId?: unknown; messageId?: unknown };
  if (typeof connectionId !== 'string' || !UUID_RE.test(connectionId) || typeof messageId !== 'string' || !UUID_RE.test(messageId)
    || typeof providerMessageId !== 'string' || !['accepted', 'delivered', 'failed'].includes(state ?? '')) throw new Error('Invalid SMS report job');
  const failure = state === 'failed' ? (reason && (SMS_PROVIDER_CODES as readonly string[]).includes(reason) ? reason : 'provider_failed') : null;
  await smsWorkerTx(accountId, async (tx) => {
    // The provider knows the person as opted out, whichever attempt this is about. "Do not disturb" says nothing about us: no change.
    // Before the SMS row is locked, as in send.ts: a merge locks contacts before SMS.
    if (failure === 'opted_out') await recordSmsOptOut(tx, accountId, async () => (await tx.$queryRaw<{ contact_id: string | null }[]>`
      SELECT contact_id::text AS contact_id FROM sms_messages WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND connection_id=${connectionId}::uuid`)[0]?.contact_id ?? null, 'system');
    await lockFallbackContact(tx, accountId, messageId);
    const [row] = await tx.$queryRaw<{ status: SmsStatus; provider_message_id: string | null }[]>`SELECT status, provider_message_id FROM sms_messages
      WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid AND connection_id=${connectionId}::uuid FOR UPDATE`;
    // Not a row of this workspace and connection, or a report about another attempt of the same row. "Delivered" counts for any attempt: the
    // address is signed for this one SMS, so the person has it.
    if (!row || (row.provider_message_id && row.provider_message_id !== providerMessageId && state !== 'delivered')) return;
    if (row.status === 'delivered' && state === 'delivered')
      await tx.$executeRaw`UPDATE sms_messages SET delivered_at=COALESCE(delivered_at, now()) WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid`;
    // A failed or skipped row without this provider id: another attempt did reach the provider after all. For the same id only "delivered" counts:
    // the person has the SMS, so nothing may send it again.
    const corrected = ['failed', 'skipped'].includes(row.status) && (state === 'delivered' || (state === 'accepted' && row.provider_message_id !== providerMessageId));
    if (!['queued', 'unclear', 'accepted'].includes(row.status) && !corrected) return;
    await tx.$executeRaw`UPDATE sms_messages SET status=${state}, reason_code=${failure}, provider_code=${providerCode ?? null}, provider_message_id=${providerMessageId},
        accepted_at=CASE WHEN ${state === 'failed'} THEN accepted_at ELSE COALESCE(accepted_at, now()) END,
        delivered_at=CASE WHEN ${state === 'delivered'} THEN now() END, settled_at=CASE WHEN ${state !== 'accepted'} THEN now() END
      WHERE account_id=${accountId}::uuid AND id=${messageId}::uuid`;
    await settleSmsRecipient(tx, accountId, messageId);
    await settleFallbackStep(tx, accountId, messageId);
  });
}
