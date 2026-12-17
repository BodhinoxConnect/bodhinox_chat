// ============================================================
// Failed webhook payloads and Resend (v1.3-o, API_LOGS_ENABLED).
//
// When the last attempt of an outbound webhook delivery fails, its body is stored encrypted (newest
// 200 per endpoint, 7 days) so an admin can send it again. Only the worker role reads or writes the
// ciphertext; the app role has no grant on that column, and it is never returned by any route.
//
// Resend queues one job that names the stored row, never its content. The bytes, and so the payload
// `id` receivers dedupe on, are the same as the first time; the signature is fresh. Log lines carry
// ids and codes only.
// ============================================================

import { FAILED_PAYLOAD_DAYS, FAILED_PAYLOAD_MAX_CHARS, FAILED_PAYLOADS_PER_ENDPOINT, RESEND_CLAIM_MINUTES, apiLogsEnabled } from '@/lib/api/logs-config';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { DEFAULT_MAX_ATTEMPTS } from '@/lib/jobs/retry';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const worker = <T>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

/** Keeps the body of a delivery whose last attempt failed. A second final failure of it frees its Resend button. */
export async function storeFailedPayload(
  accountId: string, endpointId: string, deliveryId: string | null, event: string, payload: string
): Promise<void> {
  if (!apiLogsEnabled() || !deliveryId || payload.length > FAILED_PAYLOAD_MAX_CHARS) return;
  const sealed = encrypt(payload);
  await worker(accountId, async (tx) => {
    await tx.$executeRaw`INSERT INTO webhook_failed_payloads(account_id,endpoint_id,delivery_id,event,payload_encrypted)
      VALUES(${accountId}::uuid,${endpointId}::uuid,${deliveryId},${event},${sealed})
      ON CONFLICT (account_id,endpoint_id,delivery_id) DO UPDATE SET resend_requested_at=NULL`;
    await tx.$executeRaw`DELETE FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid AND id IN (
      SELECT id FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid AND endpoint_id=${endpointId}::uuid
      ORDER BY created_at DESC, id DESC OFFSET ${FAILED_PAYLOADS_PER_ENDPOINT})`;
  });
}

/** The stored body, or null when it is gone, past its 7 days, or unreadable. */
export async function loadFailedPayload(accountId: string, id: string): Promise<string | null> {
  if (!UUID.test(id)) return null;
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<{ payload_encrypted: string }[]>`
    SELECT payload_encrypted FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid AND id=${id}::uuid
      AND created_at > now() - make_interval(days => ${FAILED_PAYLOAD_DAYS}::int)`);
  if (!row) return null;
  try {
    return decrypt(row.payload_encrypted);
  } catch {
    console.error('[webhooks] stored payload unreadable', id);
    return null;
  }
}

/** Delivered after a Resend: nothing left to keep. */
export async function deleteFailedPayload(accountId: string, id: string): Promise<void> {
  await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM webhook_failed_payloads
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`);
}

/** The Resend ended without a delivery: it can be asked for again. */
export async function releaseResendClaim(accountId: string, id: string): Promise<void> {
  if (!UUID.test(id)) return;
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE webhook_failed_payloads SET resend_requested_at=NULL
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`);
}

/**
 * Claims the stored delivery and queues its job in one transaction, so a double click (or two admins)
 * queues one. A claim ends with its job (see releaseResendClaim); one whose job died ends after an hour,
 * but never while that job can still run.
 */
export async function claimResendAndQueue(
  accountId: string, endpointId: string, deliveryId: string
): Promise<'queued' | 'already_queued' | 'not_found'> {
  return worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; event: string; resend_count: number }[]>`
      UPDATE webhook_failed_payloads p SET resend_requested_at=now(), resend_count=p.resend_count+1
      WHERE p.account_id=${accountId}::uuid AND p.endpoint_id=${endpointId}::uuid AND p.delivery_id=${deliveryId}
        AND p.created_at > now() - make_interval(days => ${FAILED_PAYLOAD_DAYS}::int)
        AND (p.resend_requested_at IS NULL OR p.resend_requested_at < now() - make_interval(mins => ${RESEND_CLAIM_MINUTES}::int))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.status IN ('pending','running')
          AND j.dedupe_key = 'outbound-webhook-resend:' || p.id::text || ':' || p.resend_count::text)
      RETURNING p.id::text AS id, p.event, p.resend_count`;
    if (!row) {
      const [kept] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM webhook_failed_payloads
        WHERE account_id=${accountId}::uuid AND endpoint_id=${endpointId}::uuid AND delivery_id=${deliveryId}
          AND created_at > now() - make_interval(days => ${FAILED_PAYLOAD_DAYS}::int)`;
      return kept ? 'already_queued' : 'not_found';
    }
    // 5 attempts over about 26 minutes, not the 10 over 15 hours of a first delivery: someone is waiting for this one.
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES('webhook.delivery',${accountId}::uuid,${JSON.stringify({ endpointId, event: row.event, failedPayloadId: row.id })}::jsonb,
        ${`outbound-webhook-resend:${row.id}:${row.resend_count}`},${DEFAULT_MAX_ATTEMPTS})
      ON CONFLICT(dedupe_key) DO NOTHING`;
    return 'queued';
  });
}

/** A delivery whose payload is still stored: never the payload itself. */
export interface StoredFailedDelivery { delivery_id: string; event: string; created_at: string; resend: 'available' | 'queued' }

/** An endpoint's stored deliveries that are not among `logged`, newest first. Metadata columns only (app role, admins by RLS). */
export async function storedFailedDeliveries(tenant: TenantContext, endpointId: string, logged: string[]): Promise<StoredFailedDelivery[]> {
  if (!UUID.test(endpointId)) return [];
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<{ delivery_id: string; event: string; created_at: Date; queued: boolean }[]>`
    SELECT delivery_id, event, created_at,
      COALESCE(resend_requested_at > now() - make_interval(mins => ${RESEND_CLAIM_MINUTES}::int), false) AS queued
    FROM webhook_failed_payloads WHERE account_id=${tenant.accountId}::uuid AND endpoint_id=${endpointId}::uuid
      AND created_at > now() - make_interval(days => ${FAILED_PAYLOAD_DAYS}::int) AND delivery_id <> ALL(${logged}::text[])
    ORDER BY created_at DESC, id DESC LIMIT ${FAILED_PAYLOADS_PER_ENDPOINT}`);
  return rows.map(({ queued, created_at, ...row }) => ({ ...row, created_at: created_at.toISOString(), resend: queued ? 'queued' : 'available' }));
}

/** Which of an endpoint's deliveries can be sent again, or are waiting to be. Metadata columns only (app role). */
export async function failedPayloadStates(
  tx: TenantTransaction, accountId: string, endpointId: string
): Promise<Map<string, 'available' | 'queued'>> {
  const rows = await tx.$queryRaw<{ delivery_id: string; queued: boolean }[]>`
    SELECT delivery_id, COALESCE(resend_requested_at > now() - make_interval(mins => ${RESEND_CLAIM_MINUTES}::int), false) AS queued
    FROM webhook_failed_payloads WHERE account_id=${accountId}::uuid AND endpoint_id=${endpointId}::uuid
      AND created_at > now() - make_interval(days => ${FAILED_PAYLOAD_DAYS}::int)`;
  return new Map(rows.map((row) => [row.delivery_id, row.queued ? 'queued' : 'available']));
}
