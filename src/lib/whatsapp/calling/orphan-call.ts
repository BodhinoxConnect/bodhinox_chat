/**
 * Ends a call we placed that nobody is on (v2.0-c). A dial whose result was unclear is closed as 'unknown' here and in
 * the browser, but Meta may have placed it: when its connect or ACCEPTED webhook then arrives, the customer's phone
 * rings (and is billed once answered) with no agent. The webhook queues this job in its own transaction, once per call,
 * and Meta is asked once to terminate. An unclear or refused result is final and never sent again; the terminate
 * webhook settles the row. Payload: the call id. Logs carry the call id and an outcome.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { decrypt } from '../encryption';
import { MetaApiError } from '../meta-api';
import { getNumberConfig, isNumberDisconnected } from '../numbers';
import { callAction } from './meta-calls';

export const ORPHAN_CALL_JOB = 'whatsapp.call_orphan_terminate';

export async function queueOrphanTerminate(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES (${ORPHAN_CALL_JOB}, ${accountId}::uuid, ${JSON.stringify({ callId })}::jsonb, ${`call-orphan-terminate:${callId}`}, now(), 3)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

export async function runOrphanTerminate(
  accountId: string, callId: string, client: { callAction: typeof callAction } = { callAction },
): Promise<'ended' | 'skipped' | 'refused' | 'uncertain'> {
  const target = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    // Settled meanwhile (its terminate webhook came first): nothing to end.
    const [row] = await tx.$queryRaw<{ meta_call_id: string; whatsapp_config_id: string }[]>`
      SELECT meta_call_id, whatsapp_config_id::text AS whatsapp_config_id FROM whatsapp_calls
      WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND direction = 'outbound' AND status = 'unknown'
        AND meta_call_id NOT LIKE 'pending/%'`;
    if (!row) return null;
    const number = await getNumberConfig(tx, accountId, row.whatsapp_config_id);
    if (isNumberDisconnected(number)) return null;
    return { metaCallId: row.meta_call_id, phoneNumberId: number.phone_number_id, accessToken: decrypt(number.access_token) };
  }, getWorkerPrisma());
  let outcome: 'ended' | 'skipped' | 'refused' | 'uncertain' = 'skipped';
  if (target) {
    const { metaCallId, ...auth } = target;
    try {
      await dispatchOnce(accountId, `call-orphan-terminate:${callId}`, async () => {
        await client.callAction({ ...auth, callId: metaCallId, action: 'terminate' });
        return { ended: true };
      });
      outcome = 'ended';
    } catch (error) {
      if (error instanceof UncertainDispatchError) outcome = 'uncertain';
      else if (error instanceof MetaApiError) outcome = 'refused';
      else throw error;
    }
  }
  console.warn('[calls] orphan terminate', { call: callId, outcome });
  return outcome;
}
