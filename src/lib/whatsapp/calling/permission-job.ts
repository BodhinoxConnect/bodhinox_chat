/**
 * The optional automatic permission request after a missed call (v2.0-c). Queued by notifyCall in the transaction
 * that marks the call missed; everything is checked again here. One request per missed call: the event row's unique
 * call_id and the send's intent key make a retry unable to send twice. A refusal, a 4xx and an unclear result all
 * finish the job; only a database error retries it. Payload: the call id.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { CallError } from '@/lib/calls/errors';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { callingOutboundEnabled } from './flag';
import { requestCallPermission, type PermissionMetaClient } from './permissions';

export const CALL_PERMISSION_JOB = 'whatsapp.call_permission_request';
const DELAY_SECONDS = 20;
/** A call that ended longer ago than this is not followed up. */
const MAX_AGE_MINUTES = 30;

/** Same transaction as the missed call, so it is queued exactly when the call is recorded as missed. */
export async function queueAutoPermissionRequest(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  if (!callingOutboundEnabled()) return;
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES (${CALL_PERMISSION_JOB}, ${accountId}::uuid, ${JSON.stringify({ callId })}::jsonb, ${`call-permission-auto:${callId}`},
      now() + make_interval(secs => ${DELAY_SECONDS}::int), 3)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

export async function runAutoPermissionRequest(
  accountId: string, callId: string, client?: PermissionMetaClient,
): Promise<'sent' | 'skipped' | 'refused' | 'uncertain'> {
  if (!callingOutboundEnabled()) return 'skipped';
  const conversationId = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ conversation_id: string }[]>`
      SELECT c.conversation_id::text AS conversation_id FROM whatsapp_calls c
      JOIN whatsapp_call_settings s ON s.account_id = c.account_id AND s.whatsapp_config_id = c.whatsapp_config_id
      WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.direction = 'inbound' AND c.status = 'missed'
        AND c.contact_id IS NOT NULL AND c.conversation_id IS NOT NULL
        AND c.ended_at > now() - make_interval(mins => ${MAX_AGE_MINUTES}::int) AND s.auto_permission_request`;
    return row?.conversation_id ?? null;
  }, getWorkerPrisma());
  if (!conversationId) return 'skipped';
  try {
    const sent = await requestCallPermission({ accountId, role: 'owner', conversationId, source: 'auto_missed', callId }, client);
    return sent ? 'sent' : 'skipped';
  } catch (error) {
    if (error instanceof UncertainDispatchError) return 'uncertain';
    if (error instanceof CallError) return 'refused';
    throw error;
  }
}
