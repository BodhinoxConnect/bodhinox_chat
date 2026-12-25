/**
 * Declines a call that came in outside the number's calling hours (left-a). The webhook stores the call as missed and
 * queues this job in the same transaction, once per call; Meta is asked once to reject it, and only while it can still
 * be ringing. A refused or unclear result is final and never sent again: the customer's phone then simply rings out,
 * and the later webhooks change nothing because the call is already ended. Payload: the call id. Logs carry the call id
 * and an outcome.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { decrypt } from '../encryption';
import { MetaApiError } from '../meta-api';
import { getNumberConfig, isNumberDisconnected } from '../numbers';
import { callHoursEnabled } from './flag';
import { callAction } from './meta-calls';
import { RING_TIMEOUT_SECONDS } from './state';

export const HOURS_REJECT_JOB = 'whatsapp.call_hours_reject';

export async function queueHoursReject(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES (${HOURS_REJECT_JOB}, ${accountId}::uuid, ${JSON.stringify({ callId })}::jsonb, ${`call-hours-reject:${callId}`}, now(), 3)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

export async function runHoursReject(
  accountId: string, callId: string, client: { callAction: typeof callAction } = { callAction },
): Promise<'rejected' | 'skipped' | 'refused' | 'uncertain'> {
  const target = !callHoursEnabled() ? null : await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ meta_call_id: string; whatsapp_config_id: string }[]>`
      SELECT meta_call_id, whatsapp_config_id::text AS whatsapp_config_id FROM whatsapp_calls
      WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND direction = 'inbound' AND status = 'missed' AND outside_hours
        AND started_at > now() - make_interval(secs => ${RING_TIMEOUT_SECONDS}::int)`;
    if (!row) return null;
    const number = await getNumberConfig(tx, accountId, row.whatsapp_config_id);
    if (isNumberDisconnected(number)) return null;
    return { metaCallId: row.meta_call_id, phoneNumberId: number.phone_number_id, accessToken: decrypt(number.access_token) };
  }, getWorkerPrisma());
  let outcome: 'rejected' | 'skipped' | 'refused' | 'uncertain' = 'skipped';
  if (target) {
    const { metaCallId, ...auth } = target;
    try {
      await dispatchOnce(accountId, `call-hours-reject:${callId}`, async () => {
        await client.callAction({ ...auth, callId: metaCallId, action: 'reject' });
        return { rejected: true };
      });
      outcome = 'rejected';
    } catch (error) {
      if (error instanceof UncertainDispatchError) outcome = 'uncertain';
      else if (error instanceof MetaApiError) outcome = 'refused';
      else throw error;
    }
  }
  console.warn('[calls] hours reject', { call: callId, outcome });
  return outcome;
}
